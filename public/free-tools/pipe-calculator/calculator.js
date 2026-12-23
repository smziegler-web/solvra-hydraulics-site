// Single-pipe calculator. © 2026 Solvra Hydraulics LLC
// Built from TypeScript kept outside this repository.
(() => {
  // src/solver.ts
  var SolveError = class extends Error {
  };
  var RANKINE = 459.67;
  var AIR_MW = 28.9644;
  var R_PSIA = 10.7316;
  var R_BTU = 1.98588;
  var PSIA_FT3_TO_BTU = 144 / 778.169;
  var FTLBF_PER_BTU = 778.169;
  var GC = 32.174;
  var CP_TO_LB_FT_S = 67196899481e-14;
  var FT_TO_M = 1 / 3.28084;
  var IN_TO_M = 1 / 39.3701;
  var PSI_TO_PA = 1 / 14504e-8;
  var BPD_TO_M3S = 1 / 543439.65056533;
  var KGM3_TO_LBFT3 = 0.0624279;
  var G_SI = 9.80665;
  function frictionFactor(reynolds, relativeRoughness) {
    const turbulent = 0.25 / Math.log10(relativeRoughness / 3.7 + 5.74 / Math.pow(reynolds, 0.9)) ** 2;
    const laminar = 64 / reynolds;
    if (reynolds >= 4e3) return turbulent;
    if (reynolds <= 2e3) return laminar;
    const x = (reynolds - 2e3) / 2e3;
    return turbulent * x + laminar * (1 - x);
  }
  var RedlichKwongGas = class {
    sg;
    tc;
    pc;
    mw;
    a;
    b;
    /** Pseudo-critical temperature (°R) and pressure (psia) default to Sutton's fit to gas gravity. */
    constructor(sg, critical) {
      this.sg = sg;
      this.tc = critical?.tc ?? 169.2 + 349.5 * sg - 74 * sg * sg;
      this.pc = critical?.pc ?? 756.8 - 131 * sg - 3.6 * sg * sg;
      this.mw = AIR_MW * sg;
      this.a = 0.42748 * R_PSIA ** 2 * this.tc ** 2.5 / this.pc;
      this.b = 0.08664 * R_PSIA * this.tc / this.pc;
    }
    /** Largest real root of Z³ − Z² + (A − B − B²)Z − AB = 0, the gas root. */
    z(pPsia, tR) {
      const tr = tR / this.tc;
      const pr = pPsia / this.pc;
      const A = 0.42748 * pr / tr ** 2.5;
      const B = 0.08664 * pr / tr;
      const c = A - B - B * B;
      let z = 1 + B;
      for (let i = 0; i < 100; i++) {
        const step = (((z - 1) * z + c) * z - A * B) / ((3 * z - 2) * z + c);
        z -= step;
        if (Math.abs(step) < 1e-13) break;
      }
      return z;
    }
    /**
     * Ideal-gas heat capacity, BTU/lbmol·°R. Cp/R = A + B·T + C·T² (T in K) fitted within
     * 0.6% from −60 to 310 °F to the ideal-gas parts of the reference equations of state for
     * methane (Setzmann and Wagner 1991), ethane (Bücker and Wagner 2006) and propane
     * (Lemmon and others 2009). The gas is treated as methane plus an equal mix of ethane
     * and propane that gives the right molecular weight.
     */
    idealCp(tR) {
      const t = tR / 1.8;
      const methane = 4.2102 - 37174e-7 * t + 134836e-10 * t * t;
      const ethane = 2.9455 + 84695e-7 * t + 95707e-10 * t * t;
      const propane = 2.584 + 0.0189022 * t + 692e-8 * t * t;
      const heavier = (this.mw - 16.043) / ((30.07 + 44.097) / 2 - 16.043);
      return R_BTU * (methane + heavier * ((ethane + propane) / 2 - methane));
    }
    state(pPsia, tR) {
      const { a, b, mw } = this;
      const z = this.z(pPsia, tR);
      const v = z * R_PSIA * tR / pPsia;
      const root = Math.sqrt(tR);
      const dPdT = R_PSIA / (v - b) + a / (2 * tR * root * v * (v + b));
      const dPdV = -R_PSIA * tR / (v - b) ** 2 + a * (2 * v + b) / (root * (v * (v + b)) ** 2);
      const cvResidual = 0.75 * a / (b * tR * root) * Math.log(1 + b / v) * PSIA_FT3_TO_BTU;
      const cv = this.idealCp(tR) - R_BTU + cvResidual;
      const cp = cv + -tR * dPdT * dPdT / dPdV * PSIA_FT3_TO_BTU;
      const dVdT = -dPdT / dPdV;
      return {
        z,
        densityLbFt3: mw / v,
        cp: cp / mw,
        jt: (tR * dVdT - v) * PSIA_FT3_TO_BTU / cp,
        sonicFtS: Math.sqrt(-v * v * dPdV / mw * 144 * GC * cp / cv)
      };
    }
    /** Lee-Gonzalez-Eakin viscosity, cP */
    viscosity(tR, densityLbFt3) {
      const m = this.mw;
      const x = 3.5 + 986 / tR + 0.01 * m;
      const y = 2.4 - 0.2 * x;
      const k = (9.4 + 0.02 * m) * tR ** 1.5 / (209 + 19 * m + tR);
      return k * 1e-4 * Math.exp(x * (densityLbFt3 * 0.0160185) ** y);
    }
  };
  function buriedPipeU(p) {
    const ro = p.outerDiameterIn / 24;
    const wall = Math.log(p.outerDiameterIn / p.innerDiameterIn) / p.pipeK;
    const soil = Math.acosh((p.coverFt + ro) / ro) / p.soilK;
    return 1 / (ro * (wall + soil));
  }
  function marchGas(pipe, q, pIn, length) {
    const { gas, heat, segments: n } = pipe;
    const massLbS = q * 1e6 * pipe.stdDensity / 86400;
    const dL = length / n;
    const dH = pipe.elev / n;
    const p = [pIn];
    const t = [pipe.tInF];
    let jtCooling = 0;
    let fSum = 0;
    let reSum = 0;
    let muSum = 0;
    for (let i = 0; i < n; i++) {
      const p1 = p[i];
      const t1 = t[i];
      let p2 = p1;
      let t2 = t1;
      let tMean = t1;
      let settled = false;
      let f = 0;
      let re = 0;
      let mu = 0;
      let stepJt = 0;
      for (let k = 0; k < 200; k++) {
        const tR = tMean + RANKINE;
        const pMean = 2 / 3 * (p1 + p2 - p1 * p2 / (p1 + p2));
        const z1 = gas.z(p1, tR);
        const z2 = gas.z(p2, tR);
        const z = 0.5 * (z1 + z2);
        const rho = 0.5 * gas.mw / (R_PSIA * tR) * (p1 / z1 + p2 / z2);
        mu = gas.viscosity(tR, rho);
        re = massLbS / pipe.areaFt2 * (pipe.d / 12) / (mu * CP_TO_LB_FT_S);
        f = frictionFactor(re, pipe.roughness / pipe.d);
        const lift = 0.0375 * gas.sg * dH * pMean * pMean / (z * tR);
        const friction = dL / 5280 * (q * 1e6) ** 2 * gas.sg * tR * z * f / pipe.alpha ** 2;
        const p2sq = p1 * p1 - lift - friction;
        if (!(p2sq > 0)) return null;
        const p2New = Math.sqrt(p2sq);
        let t2New = t1;
        let tMeanNew = t1;
        if (heat) {
          const s = gas.state(pMean, tR);
          const areaU = heat.u * Math.PI * (heat.outerDiameterIn / 12) * dL;
          const x = areaU / (massLbS * 3600 * s.cp);
          stepJt = heat.jouleThomson ? s.jt * (p1 - p2New) : 0;
          const source = heat.jouleThomson ? -stepJt - dH / (FTLBF_PER_BTU * s.cp) : 0;
          const g1 = x > 1e-9 ? -Math.expm1(-x) / x : 1 - x / 2;
          const g2 = x > 1e-4 ? (1 - g1) / x : 0.5 - x / 6;
          const gap = heat.soilTempF - t1;
          t2New = t1 + (gap * x + source) * g1;
          tMeanNew = t1 + (gap * x + source) * g2;
          if (!(t2New > -RANKINE + 50)) return null;
        }
        const change = Math.abs(p2New - p2) / p1 + Math.abs(tMeanNew - tMean) / 500;
        p2 = p2New;
        t2 = t2New;
        tMean = tMeanNew;
        if (change < 1e-12) {
          settled = true;
          break;
        }
      }
      if (!settled) return null;
      p.push(p2);
      t.push(t2);
      jtCooling += stepJt;
      fSum += f;
      reSum += re;
      muSum += mu;
    }
    return {
      pOut: p[n],
      p,
      t,
      jtCooling,
      frictionFactor: fSum / n,
      reynolds: reSum / n,
      viscosity: muSum / n
    };
  }
  function bisect(over, lo, hi) {
    for (let i = 0; i < 200; i++) {
      const mid = 0.5 * (lo + hi);
      if (mid === lo || mid === hi || hi - lo <= 1e-13 * Math.abs(hi)) break;
      if (over(mid)) hi = mid;
      else lo = mid;
    }
    return lo;
  }
  function bracket(over, start, limit) {
    let x = start;
    while (!over(x)) {
      x *= 2;
      if (x > limit) return null;
    }
    return x;
  }
  var NO_DRIVE = "There isn't enough pressure to move the fluid this way. Raise the inlet pressure, or lower the outlet pressure or the elevation rise.";
  function solveGas(input) {
    const cautions = [];
    const pb = input.basePressurePsia ?? 14.73;
    const tb = (input.baseTempF ?? 60) + RANKINE;
    const d = input.innerDiameterIn;
    const gas = new RedlichKwongGas(input.property);
    const pipe = {
      gas,
      d,
      roughness: input.roughnessIn,
      elev: input.elevationRiseFt,
      tInF: input.temperatureF,
      alpha: 77.54 * tb / pb * d ** 2.5 * input.efficiency,
      stdDensity: pb * gas.mw / (R_PSIA * tb),
      areaFt2: Math.PI * d * d / 576,
      segments: (input.heat?.internalNodes ?? DEFAULT_NODES) + 1,
      ...input.heat ? { heat: input.heat } : {}
    };
    let q = input.flow ?? 0;
    let length = input.lengthFt ?? 0;
    let pIn = (input.pressureInPsig ?? 0) + pb;
    const pOutWanted = (input.pressureOutPsig ?? 0) + pb;
    const short = (run2) => run2 === null || run2.pOut < pOutWanted;
    switch (input.mode) {
      case "flow": {
        const over = (x) => short(marchGas(pipe, x, pIn, length));
        const tiny = 1e-6 * d ** 2.5;
        if (over(tiny)) throw new SolveError(NO_DRIVE);
        const hi = bracket(over, tiny * 1e3, 1e9);
        if (hi === null) throw new SolveError("No flow rate fits these inputs. Check the length and pressures.");
        q = bisect(over, over(tiny * 1e3) ? tiny : hi / 2, hi);
        break;
      }
      case "length": {
        const over = (x) => short(marchGas(pipe, q, pIn, x));
        if (over(0.01)) throw new SolveError(NO_DRIVE);
        const hi = bracket(over, 1, MAX_LENGTH_FT * 2);
        if (hi === null || hi / 2 > MAX_LENGTH_FT)
          throw new SolveError("The pipe could be over 5,000 miles long at this flow, so there is no useful maximum length. Check the flow rate and pressures.");
        length = bisect(over, hi / 2 < 0.5 ? 0.01 : hi / 2, hi);
        break;
      }
      case "pin": {
        const over = (x) => !short(marchGas(pipe, q, x, length));
        const hi = bracket(over, pb * 0.01, MAX_PSIG * 2);
        if (hi === null || hi / 2 > MAX_PSIG)
          throw new SolveError(`The inlet pressure would have to be above ${MAX_PSIG.toLocaleString("en-US")} psig. Use a larger pipe, a lower flow rate or a shorter length.`);
        if (hi <= pb * 0.01) throw new SolveError("The inlet pressure would have to be below a full vacuum. Check the elevation and outlet pressure.");
        pIn = bisect(over, hi / 2, hi);
        break;
      }
      case "pout":
        break;
    }
    const run = marchGas(pipe, q, pIn, length);
    if (!run)
      throw new SolveError("This flow uses up all of the inlet pressure before the end of the pipe. Lower the flow rate or length, or use a larger pipe or a higher inlet pressure.");
    if (input.mode !== "pout" && Math.abs(run.pOut - pOutWanted) > 1e-4 * pOutWanted)
      throw new SolveError("The gas would reach the speed of sound before the outlet pressure gets this low. Raise the outlet pressure.");
    if (pIn - pb > MAX_PSIG)
      throw new SolveError(`The inlet pressure would have to be above ${MAX_PSIG.toLocaleString("en-US")} psig. Use a larger pipe, a lower flow rate or a shorter length.`);
    const flux = q * 1e6 * pipe.stdDensity / 86400 / pipe.areaFt2;
    const states = run.p.map((p, i) => gas.state(p, run.t[i] + RANKINE));
    const profile = states.map((s, i) => ({
      distanceFt: length * i / pipe.segments,
      pressurePsig: run.p[i] - pb,
      temperatureF: run.t[i],
      velocityFtS: flux / s.densityLbFt3,
      z: s.z,
      viscosityCp: gas.viscosity(run.t[i] + RANKINE, s.densityLbFt3),
      cp: s.cp,
      jt: s.jt
    }));
    const first = states[0];
    const last = states[states.length - 1];
    const vIn = flux / first.densityLbFt3;
    const vOut = flux / last.densityLbFt3;
    if (vOut >= last.sonicFtS)
      throw new SolveError(`The gas would have to leave the pipe faster than the speed of sound (about ${Math.round(last.sonicFtS)} ft/s), which can't happen in a pipe. Raise the outlet pressure, or use a lower flow rate or a larger pipe.`);
    if (run.t.some((t, i) => t + RANKINE < gas.tc && states[i].z < 0.45) || states.some((s) => !(s.cp > 0) || !Number.isFinite(s.sonicFtS)))
      throw new SolveError("At this pressure and temperature the fluid would act more like a liquid than a gas, so the gas method doesn't apply. Raise the temperature or lower the pressure.");
    const erosional = (input.erosionalC ?? 100) / Math.sqrt(last.densityLbFt3);
    if (vOut > erosional || vIn > (input.erosionalC ?? 100) / Math.sqrt(first.densityLbFt3))
      cautions.push("Gas velocity is above the erosional velocity.");
    if (vOut > 0.3 * last.sonicFtS)
      cautions.push("Outlet velocity is above 30% of the speed of sound. The method leaves out the pressure used to speed up the gas, so the real pressure drop will be larger.");
    if (run.pOut < pb) cautions.push("Outlet pressure is below atmospheric.");
    if (run.reynolds < 4e3) cautions.push("Flow is laminar or in transition, where pipe friction is less certain.");
    const coldest = Math.min(...run.t);
    if (coldest < 32 && input.temperatureF >= 32) cautions.push("Gas temperature falls below freezing along the pipe.");
    return {
      ok: true,
      cautions,
      results: {
        flow: q,
        lengthFt: length,
        pressureInPsig: pIn - pb,
        pressureOutPsig: run.pOut - pb,
        pressureDropPsi: pIn - run.pOut,
        velocityInFtS: vIn,
        velocityOutFtS: vOut,
        densityInLbFt3: first.densityLbFt3,
        densityOutLbFt3: last.densityLbFt3,
        viscosityCp: run.viscosity,
        reynolds: run.reynolds,
        frictionFactor: run.frictionFactor,
        temperatureOutF: run.t[run.t.length - 1],
        zIn: first.z,
        zOut: last.z,
        erosionalVelocityFtS: erosional,
        sonicVelocityFtS: last.sonicFtS,
        ...input.heat?.jouleThomson ? { jtCoolingF: run.jtCooling } : {},
        profile
      }
    };
  }
  function brineViscosity(salt, tC) {
    return 0.1 + 0.333 * salt + (1.65 + 91.9 * salt ** 3) * Math.exp(-(0.42 * (salt ** 0.8 - 0.17) ** 2 + 0.045) * tC ** 0.8);
  }
  function brineDensity(salt, T, pPa) {
    const P = pPa / 1e6;
    const S = salt;
    const water = 1 + 1e-6 * (-80 * T - 3.3 * T * T + 175e-5 * T ** 3 + 489 * P - 2 * T * P + 0.016 * T * T * P - 13e-6 * T ** 3 * P - 0.333 * P * P - 2e-3 * T * P * P);
    const brine = water + S * (0.668 + 0.44 * S + 1e-6 * (300 * P - 2400 * P * S + T * (80 + 3 * T - 3300 * S - 13 * P + 47 * P * S)));
    return brine * 1e3;
  }
  function oilViscosity(tF, api) {
    return 10 ** (10 ** (3.0324 - 0.02023 * api) * tF ** -1.163) - 1;
  }
  function oilDensity(api, tC, pPa) {
    return brineDensity(0, tC, pPa) * (141.5 / (api + 131.5));
  }
  function solveLiquid(input) {
    const cautions = [];
    const pb = input.basePressurePsia ?? 14.73;
    const D = input.innerDiameterIn * IN_TO_M;
    const area = Math.PI * D * D / 4;
    const relRough = input.roughnessIn / input.innerDiameterIn;
    const tC = (input.temperatureF - 32) * 5 / 9;
    const salt = input.fluid === "brine" ? input.property / 100 : 0;
    const oil = input.fluid === "oil";
    const mu = (oil ? oilViscosity(input.temperatureF, input.property) : brineViscosity(salt, tC)) / 1e3;
    const density = (pPsia) => oil ? oilDensity(input.property, tC, pPsia * PSI_TO_PA) : brineDensity(salt, tC, pPsia * PSI_TO_PA);
    const headM = input.elevationRiseFt * FT_TO_M;
    const reynolds = (v2, rho2) => v2 * rho2 * D / mu;
    const gradient = (v2, rho2) => frictionFactor(reynolds(v2, rho2), relRough) * rho2 * v2 * v2 / (2 * D);
    let length = (input.lengthFt ?? 0) * FT_TO_M;
    let v = (input.flow ?? 0) * BPD_TO_M3S / area;
    let pIn = (input.pressureInPsig ?? 0) + pb;
    let pOut = (input.pressureOutPsig ?? 0) + pb;
    let rho = 0;
    if (input.mode === "flow" || input.mode === "length") {
      rho = (density(pIn) + density(pOut)) / 2;
      const drive = (pIn - pOut) * PSI_TO_PA - rho * G_SI * headM;
      if (!(drive > 1e-6 * PSI_TO_PA)) throw new SolveError(NO_DRIVE);
      if (input.mode === "length") {
        length = drive / gradient(v, rho);
        if (length / FT_TO_M > MAX_LENGTH_FT)
          throw new SolveError("The pipe could be over 5,000 miles long at this flow, so there is no useful maximum length. Check the flow rate and pressures.");
      } else {
        const over = (x) => gradient(x, rho) * length > drive;
        const hi = bracket(over, 1e-9, 1e6);
        if (hi === null) throw new SolveError("No flow rate fits these inputs. Check the length and pressures.");
        v = bisect(over, over(1e-9) ? 0 : hi / 2, hi);
      }
    } else {
      let other = input.mode === "pin" ? pOut : pIn;
      for (let i = 0; ; i++) {
        const known = input.mode === "pin" ? pOut : pIn;
        rho = (density(known) + density(other)) / 2;
        const drop = (gradient(v, rho) * length + rho * G_SI * headM) / PSI_TO_PA;
        const next = input.mode === "pin" ? pOut + drop : pIn - drop;
        if (!(next > 0))
          throw new SolveError(
            input.mode === "pin" ? "The inlet pressure would have to be below a full vacuum. Check the elevation and outlet pressure." : "This flow uses up all of the inlet pressure before the end of the pipe. Lower the flow rate, length or elevation rise, or use a larger pipe or a higher inlet pressure."
          );
        if (next - pb > MAX_PSIG)
          throw new SolveError(`The ${input.mode === "pin" ? "inlet" : "outlet"} pressure would have to be above ${MAX_PSIG.toLocaleString("en-US")} psig. Check the flow rate, length and elevation.`);
        const settled = Math.abs(next - other) < 1e-10 * next;
        other = next;
        if (settled) break;
        if (i > 200) throw new SolveError("The calculation did not settle on an answer for these inputs.");
      }
      if (input.mode === "pin") pIn = other;
      else pOut = other;
    }
    const re = reynolds(v, rho);
    const f = frictionFactor(re, relRough);
    if (Math.min(pIn, pOut) < pb) cautions.push("Pressure falls below atmospheric. The liquid may not fill the pipe there, and this method assumes that it does.");
    if (re < 4e3 && re > 2e3) cautions.push("Flow is between laminar and turbulent, where pipe friction is less certain.");
    if (oil && (input.temperatureF < 70 || input.temperatureF > 295 || input.property < 16 || input.property > 58))
      cautions.push("The oil viscosity formula is published for 16 to 58 API and 70 to 295 °F. Outside that range it can be far off, so use measured viscosity if you can.");
    if (input.fluid === "brine" && input.property > 26) cautions.push("Salt content is above what water can normally hold (about 26%).");
    const vFtS = v / FT_TO_M;
    return {
      ok: true,
      cautions,
      results: {
        flow: v * area / BPD_TO_M3S,
        lengthFt: length / FT_TO_M,
        pressureInPsig: pIn - pb,
        pressureOutPsig: pOut - pb,
        pressureDropPsi: pIn - pOut,
        velocityInFtS: vFtS,
        velocityOutFtS: vFtS,
        densityInLbFt3: rho * KGM3_TO_LBFT3,
        densityOutLbFt3: rho * KGM3_TO_LBFT3,
        viscosityCp: mu * 1e3,
        reynolds: re,
        frictionFactor: f,
        temperatureOutF: input.temperatureF
      }
    };
  }
  var DEFAULT_NODES = 10;
  var MAX_PSIG = 5e3;
  var MAX_LENGTH_FT = 5e3 * 5280;
  function check(input) {
    const errors = [];
    const range = (value2, lo, hi, name, unit) => {
      if (value2 === void 0 || !Number.isFinite(value2)) errors.push(`Enter ${name}.`);
      else if (value2 < lo || value2 > hi) {
        const show2 = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 4 });
        const label = name.replace(/^(an?|the) /, "");
        errors.push(`${label[0].toUpperCase()}${label.slice(1)} has to be between ${show2(lo)} and ${show2(hi)}${unit}.`);
      }
    };
    const gas = input.fluid === "gas";
    range(input.innerDiameterIn, 0.1, 120, "an inside diameter", " in");
    range(input.roughnessIn, 0, 0.5, "a roughness", " in");
    if (input.roughnessIn > 0.05 * input.innerDiameterIn) errors.push("Roughness has to be less than 5% of the inside diameter.");
    if (input.mode !== "length") range(input.lengthFt, 1, MAX_LENGTH_FT, "a length", " ft");
    if (input.mode !== "flow") range(input.flow, 1e-6, gas ? 1e5 : 1e8, "a flow rate", gas ? " MMscfd" : " BPD");
    if (input.mode !== "pin") range(input.pressureInPsig, -14, MAX_PSIG, "an inlet pressure", " psig");
    if (input.mode !== "pout") range(input.pressureOutPsig, -14, MAX_PSIG, "an outlet pressure", " psig");
    range(input.elevationRiseFt, -3e4, 3e4, "an elevation rise (0 for level)", " ft");
    range(input.basePressurePsia ?? 14.73, 10, 16, "a base pressure", " psia");
    if (gas) {
      range(input.property, 0.55, 1.2, "a gas specific gravity", "");
      range(input.temperatureF, -20, 300, "a gas temperature", " °F");
      range(input.efficiency, 0.1, 1, "a pipeline efficiency", "");
      range(input.erosionalC, 1, 1e3, "an erosional C factor", "");
      range(input.baseTempF ?? 60, 32, 100, "a base temperature", " °F");
      if (input.heat) {
        const h = input.heat;
        range(h.soilTempF, -60, 150, "a soil temperature", " °F");
        range(h.u, 0, 1e3, "an overall U", " BTU/hr·ft²·°F");
        if (!(h.outerDiameterIn > input.innerDiameterIn)) errors.push("Outside diameter has to be larger than the inside diameter.");
        if (!Number.isInteger(h.internalNodes) || h.internalNodes < 0 || h.internalNodes > 1e3) errors.push("Internal nodes has to be a whole number up to 1,000.");
      }
    } else {
      range(input.temperatureF, 32, input.fluid === "oil" ? 300 : 212, "a temperature", " °F");
      if (input.fluid === "oil") range(input.property, 15, 70, "an oil API gravity", "");
      if (input.fluid === "brine") range(input.property, 0, 30, "a brine percent", "%");
    }
    return errors;
  }
  function solve(input) {
    const errors = check(input);
    if (errors.length) return { ok: false, errors };
    try {
      const out = input.fluid === "gas" ? solveGas(input) : solveLiquid(input);
      if (out.ok) {
        const { profile: _, ...numbers } = out.results;
        if (Object.values(numbers).some((n) => typeof n === "number" && !Number.isFinite(n)))
          return { ok: false, errors: ["The calculation did not settle on an answer for these inputs."] };
        if (Math.abs(input.elevationRiseFt) > out.results.lengthFt)
          return { ok: false, errors: ["The pipe can't be shorter than its change in elevation. Check the length and the elevation rise."] };
      }
      return out;
    } catch (e) {
      if (e instanceof SolveError) return { ok: false, errors: [e.message] };
      throw e;
    }
  }

  // src/pipe-data.ts
  var MATERIALS = {
    steel: { label: "Steel", roughnessIn: 18e-4, k: 26, optionLabel: "Wall thickness (in)" },
    poly: { label: "Poly (HDPE)", roughnessIn: 6e-5, k: 0.26, optionLabel: "SDR" }
  };
  var IPS_OD = { "2": 2.375, "3": 3.5, "4": 4.5, "6": 6.625, "8": 8.625, "10": 10.75, "12": 12.75 };
  var outerDiameter = (size) => IPS_OD[size] ?? Number(size);
  var STEEL_WALLS = {
    "2": [0.065, 0.083, 0.109, 0.154, 0.218, 0.25, 0.281, 0.343],
    "3": [0.083, 0.12, 0.156, 0.216, 0.3, 0.438, 0.6],
    "4": [0.083, 0.12, 0.188, 0.237, 0.337, 0.438, 0.531, 0.674],
    "6": [0.109, 0.134, 0.219, 0.28, 0.432, 0.562, 0.719, 0.864],
    "8": [0.109, 0.148, 0.219, 0.277, 0.322, 0.406, 0.5, 0.719, 0.906],
    "10": [0.134, 0.165, 0.25, 0.307, 0.365, 0.5, 0.594, 0.719, 1.125],
    "12": [0.156, 0.18, 0.25, 0.33, 0.375, 0.406, 0.5, 0.688, 0.844],
    "14": [0.25, 0.312, 0.375, 0.438, 0.594, 0.75, 0.938, 1.25],
    "16": [0.25, 0.312, 0.375, 0.5, 0.656, 0.844, 1.031, 1.438],
    "18": [0.25, 0.312, 0.375, 0.438, 0.562, 0.75, 0.938, 1.156],
    "20": [0.25, 0.375, 0.5, 0.594, 0.812, 1.031, 1.281],
    "24": [0.25, 0.375, 0.562, 0.688, 0.969, 1.219, 1.531],
    "30": [0.312, 0.375, 0.5, 0.625],
    "36": [0.312, 0.375, 0.5, 0.625, 0.75]
  };
  var POLY_SIZES = ["2", "3", "4", "6", "8", "10", "12", "16", "20", "22", "24", "26", "28", "30"];
  var POLY_SDR = [7, 9, 11, 13.5, 17, 26];
  var round = (n, places) => Math.round(n * 10 ** places) / 10 ** places;
  var bySize = (a, b) => Number(a) - Number(b);
  function sizes(material2) {
    return material2 === "steel" ? Object.keys(STEEL_WALLS).sort(bySize) : POLY_SIZES;
  }
  function options(material2, size) {
    if (material2 === "steel")
      return STEEL_WALLS[size].map((wall) => ({
        label: wall.toFixed(3),
        innerDiameterIn: round(outerDiameter(size) - 2 * wall, 3)
      }));
    const od = outerDiameter(size);
    return POLY_SDR.filter((sdr) => !(size === "30" && sdr === 7)).map((sdr) => ({
      label: `SDR ${sdr}`,
      innerDiameterIn: round(od - 2.12 * (od / sdr), 2)
    }));
  }
  var SOILS = [
    { label: "Dry sand", k: 0.2 },
    { label: "Sandy soil", k: 0.35 },
    { label: "Average soil", k: 0.4 },
    { label: "Moist clay", k: 0.5 },
    { label: "Wet soil", k: 0.6 },
    { label: "Saturated soil", k: 0.8 }
  ];

  // src/page.ts
  var $ = (id) => document.getElementById(id);
  var all = (selector) => document.querySelectorAll(selector);
  var form = $("calculator");
  var output = $("results");
  var title = $("results-title");
  var TYPES = {
    gas: [["Dry gas (0.58)", "0.58"], ["Wet gas (0.75)", "0.75"], ["Rich gas (0.85)", "0.85"]],
    oil: [["Condensate (55 API)", "55"], ["West Texas Light (43 API)", "43"], ["West Texas Intermediate (39.6 API)", "39.6"], ["West Texas Sour (32 API)", "32"], ["Heavy oil (20 API)", "20"]]
  };
  var SOLVED_FIELD = { flow: "flow", length: "length", pin: "inlet-pressure", pout: "outlet-pressure" };
  var value = (id) => $(id).value;
  var checked = (id) => $(id).checked;
  var mode = () => value("solve-for");
  var fluid = () => value("fluid");
  var isGas = () => fluid() === "gas";
  var isOwnPipe = () => value("material") === "own";
  var material = () => value("material");
  function number(id) {
    const text = value(id).trim().replace(/\u2212/g, "-");
    return /^[+-]?(\d{1,3}(,\d{3})+|\d+)?(\.\d*)?$/.test(text) && /\d/.test(text) ? Number(text.replace(/,/g, "")) : NaN;
  }
  function element(tag, className = "", text = "") {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }
  function fill(id, items, chosen2) {
    const select = $(id);
    select.replaceChildren(...items.map(([label, v]) => new Option(label, v)));
    if (chosen2 !== void 0 && items.some(([, v]) => v === chosen2)) select.value = chosen2;
  }
  var typedFlow = { gas: "", liquid: "" };
  var typedProperty = { gas: { type: "", value: "" }, oil: { type: "", value: "" }, brine: { type: "", value: "" }, water: { type: "", value: "" } };
  var chosen = { steel: { size: "20", wall: "0.375" }, poly: { size: "8", wall: "SDR 11" } };
  var typedPipe = { diameter: "", roughness: "" };
  var typedU = { list: "", own: "" };
  var parked = "";
  var parkedField = "";
  function chooseMaterial() {
    if (isOwnPipe()) {
      $("inside-diameter").value = typedPipe.diameter;
      $("roughness").value = typedPipe.roughness;
      return;
    }
    const m = material();
    fill("size", sizes(m).map((s) => [s, s]), chosen[m].size);
    $("wall-label").textContent = MATERIALS[m].optionLabel;
    chooseSize(chosen[m].wall);
  }
  function chooseSize(preferred = value("wall")) {
    const list = options(material(), value("size"));
    fill("wall", list.map((o) => [o.label, o.label]), preferred);
    choosePipe();
  }
  function choosePipe() {
    const m = material();
    chosen[m] = { size: value("size"), wall: value("wall") };
    $("inside-diameter").value = String(options(m, value("size")).find((o) => o.label === value("wall")).innerDiameterIn);
    $("roughness").value = MATERIALS[m].roughnessIn.toFixed(6).replace(/0+$/, "");
  }
  var heatDiameterIn = () => isOwnPipe() ? number("inside-diameter") * (1 + 1e-9) : outerDiameter(value("size"));
  var listedU = () => buriedPipeU({ outerDiameterIn: heatDiameterIn(), innerDiameterIn: number("inside-diameter"), pipeK: MATERIALS[material()].k, soilK: number("soil-k"), coverFt: number("cover") });
  function chooseFluid() {
    const f = fluid();
    if (f === "gas" || f === "oil") {
      fill("fluid-type", [["Choose a type", ""], ...TYPES[f], ["Custom", "custom"]], typedProperty[f].type);
      $("fluid-type-label").textContent = f === "gas" ? "Gas type" : "Oil type";
    }
    $("property").value = typedProperty[f].value;
    $("property-label").textContent = { gas: "Specific gravity", oil: "API gravity", brine: "Salt (% by weight)", water: "" }[f];
    $("flow-label").textContent = isGas() ? "Flow rate (MMscfd)" : "Flow rate (barrels per day)";
    const kept = typedFlow[isGas() ? "gas" : "liquid"];
    if (mode() === "flow") parked = kept;
    else $("flow").value = kept;
  }
  function chooseType() {
    if (value("fluid-type") !== "custom") $("property").value = value("fluid-type");
  }
  function chooseMode() {
    if (parkedField) $(parkedField).value = $(parkedField).dataset.solved || parked;
    if (parkedField === "flow") typedFlow[isGas() ? "gas" : "liquid"] = value("flow");
    parkedField = SOLVED_FIELD[mode()];
    parked = $(parkedField).value;
    delete $(parkedField).dataset.solved;
    $(parkedField).value = "";
  }
  function arrange() {
    const f = fluid();
    const heat = isGas() && checked("heat");
    const ownPipe = isOwnPipe();
    const ownU = ownPipe || checked("own-u");
    for (const e of all("[data-for]")) e.hidden = !e.dataset.for.split(" ").includes(f);
    for (const e of all("[data-pipe]")) e.hidden = ownPipe;
    for (const e of all("[data-heat]")) e.hidden = !heat || e.dataset.u === "soil" && ownU || e.dataset.u === "list" && ownPipe;
    $("own-note").hidden = !ownPipe;
    for (const id of ["inside-diameter", "roughness"]) {
      if (ownPipe) $(id).setAttribute("aria-describedby", "own-note");
      else $(id).removeAttribute("aria-describedby");
    }
    $("u-note").textContent = ownPipe ? "Based on the inside surface of the pipe, since the page doesn't know the wall." : "Based on the outside surface of the pipe.";
    $("inside-diameter").readOnly = $("roughness").readOnly = !ownPipe;
    $("property").readOnly = (f === "gas" || f === "oil") && !["", "custom"].includes(value("fluid-type"));
    $("soil-k").readOnly = value("soil") !== "custom";
    $("overall-u").readOnly = !ownU;
    $("temperature-label").textContent = heat ? "Inlet temperature (°F)" : "Temperature (°F)";
    for (const e of all("[data-solves]")) {
      const input = e.querySelector("input");
      input.disabled = e.dataset.solves === mode();
      input.placeholder = input.disabled ? "Solved for you" : "";
    }
    if (ownU) $("overall-u").value = ownPipe ? typedU.own : typedU.list;
    else if (heat) {
      const u = listedU();
      $("overall-u").value = number("cover") > 0 && number("soil-k") > 0 && Number.isFinite(u) && u > 0 ? u.toFixed(4) : "";
    }
  }
  function read() {
    const errors = [];
    const fields = [];
    const need = (id, name) => {
      const n = number(id);
      if (Number.isNaN(n)) {
        errors.push(`Enter ${name}.`);
        fields.push(id);
      }
      return n;
    };
    const m = mode();
    const gas = isGas();
    const input = {
      mode: m,
      fluid: fluid(),
      temperatureF: need("temperature", gas && checked("heat") ? "an inlet temperature" : "a temperature"),
      property: fluid() === "water" ? 0 : need("property", { gas: "a specific gravity", oil: "an API gravity", brine: "the salt percent", water: "" }[fluid()] + (fluid() !== "brine" && value("fluid-type") === "" ? ", or choose a type" : "")),
      innerDiameterIn: need("inside-diameter", "an inside diameter"),
      roughnessIn: need("roughness", "a roughness"),
      elevationRiseFt: need("elevation", "an elevation rise, or 0 for level pipe"),
      basePressurePsia: need("base-pressure", "a base pressure")
    };
    if (m !== "flow") input.flow = need("flow", "a flow rate");
    if (m !== "length") input.lengthFt = need("length", "a length") * (value("length-unit") === "mi" ? 5280 : 1);
    if (m !== "pin") input.pressureInPsig = need("inlet-pressure", "an inlet pressure");
    if (m !== "pout") input.pressureOutPsig = need("outlet-pressure", "an outlet pressure");
    if (gas) {
      input.efficiency = need("efficiency", "a pipeline efficiency");
      input.erosionalC = need("erosional-c", "an erosional C factor");
      input.baseTempF = need("base-temperature", "a base temperature");
      if (checked("heat")) {
        const ownU = isOwnPipe() || checked("own-u");
        if (!ownU) {
          if (!(number("cover") > 0)) errors.push("Enter a depth to the top of the pipe above 0 ft, or enter your own U."), fields.push("cover");
          if (!(number("soil-k") > 0)) errors.push("Enter a soil conductivity above 0."), fields.push("soil-k");
        }
        const soilTempF = need("soil-temperature", "a soil temperature");
        const u = errors.length && !ownU ? NaN : ownU ? need("overall-u", "an overall U") : listedU();
        input.heat = { soilTempF, u, outerDiameterIn: heatDiameterIn(), jouleThomson: checked("jt"), internalNodes: Number(value("nodes")) };
      }
    }
    return { input, errors, fields };
  }
  var show = (n, places) => n.toLocaleString("en-US", { minimumFractionDigits: places, maximumFractionDigits: places }).replace(/^-(0(\.0+)?)$/, "$1");
  var scaled = (n, places) => n !== 0 && Math.abs(n) < 10 ** (1 - places) ? n.toPrecision(3) : show(n, places);
  function answer(m, r) {
    const miles = value("length-unit") === "mi";
    const [label, n, places, unit] = {
      flow: ["Maximum flow rate", r.flow, isGas() ? 2 : 0, isGas() ? "MMscfd" : "BPD"],
      length: ["Maximum length", miles ? r.lengthFt / 5280 : r.lengthFt, miles ? 2 : 0, miles ? "mi" : "ft"],
      pin: ["Inlet pressure", r.pressureInPsig, 1, "psig"],
      pout: ["Outlet pressure", r.pressureOutPsig, 1, "psig"]
    }[m];
    return [label, scaled(n, places), unit, String(Number(n.toPrecision(8)))];
  }
  function messages(kind, list) {
    const ul = element("ul", `messages ${kind}`);
    ul.append(...list.map((m) => element("li", "", m)));
    return ul;
  }
  function draw(outcome, input) {
    if (!outcome.ok) {
      title.textContent = "No result";
      output.replaceChildren(messages("errors", outcome.errors));
      return;
    }
    const r = outcome.results;
    const gas = input.fluid === "gas";
    const [label, text, unit, plain] = answer(input.mode, r);
    const solved = $(SOLVED_FIELD[input.mode]);
    solved.value = solved.dataset.solved = plain;
    title.textContent = "Results";
    const headline = element("p", "answer");
    const strong = element("strong", "", text + " ");
    strong.append(element("small", "", unit));
    headline.append(element("span", "", label), strong);
    const rows = [["Pressure drop", `${show(r.pressureDropPsi, 1)} psi`]];
    if (input.heat) {
      rows.push(["Outlet temperature", `${show(r.temperatureOutF, 1)} °F`]);
      if (r.jtCoolingF !== void 0) rows.push(["Joule-Thomson cooling along the pipe", `${show(r.jtCoolingF, 1)} °F`]);
    }
    if (gas) {
      rows.push(
        ["Velocity at inlet", `${scaled(r.velocityInFtS, 1)} ft/s`],
        ["Velocity at outlet", `${scaled(r.velocityOutFtS, 1)} ft/s`],
        ["Erosional velocity at outlet", `${show(r.erosionalVelocityFtS, 1)} ft/s`],
        ["Speed of sound at outlet", `${show(r.sonicVelocityFtS, 0)} ft/s`],
        ["Density at inlet", `${show(r.densityInLbFt3, 3)} lb/ft³`],
        ["Density at outlet", `${show(r.densityOutLbFt3, 3)} lb/ft³`],
        ["Compressibility (Z) at inlet", show(r.zIn, 4)],
        ["Compressibility (Z) at outlet", show(r.zOut, 4)]
      );
    } else rows.push(["Velocity", `${scaled(r.velocityInFtS, 2)} ft/s`], ["Density", `${show(r.densityInLbFt3, 2)} lb/ft³`]);
    rows.push(["Viscosity", `${gas ? show(r.viscosityCp, 4) : scaled(r.viscosityCp, 3)} cP`], ["Reynolds number", show(r.reynolds, 0)], ["Friction factor (Darcy)", show(r.frictionFactor, 5)]);
    const list = element("dl", "numbers");
    for (const [name, v] of rows) {
      const row = element("div");
      row.append(element("dt", "", name), element("dd", "", v));
      list.append(row);
    }
    output.replaceChildren(headline, ...outcome.cautions.length ? [messages("cautions", outcome.cautions)] : [], list);
    if (input.heat && r.profile) {
      const miles = value("length-unit") === "mi";
      const total = miles ? r.lengthFt / 5280 : r.lengthFt;
      const table = element("table", "nodes");
      const head = element("tr");
      head.append(...[miles ? "Miles" : "Feet", "psig", "°F", "ft/s", "Z"].map((h) => {
        const th = element("th", "", h);
        th.setAttribute("scope", "col");
        return th;
      }));
      const body = element("tbody");
      for (const p of r.profile) {
        const tr = element("tr");
        tr.append(...[show(miles ? p.distanceFt / 5280 : p.distanceFt, total < 10 ? 2 : total < 1e3 ? 1 : 0), show(p.pressurePsig, 1), show(p.temperatureF, 1), scaled(p.velocityFtS, 1), show(p.z, 4)].map((t) => element("td", "", t)));
        body.append(tr);
      }
      const thead = element("thead");
      thead.append(head);
      table.append(thead, body);
      const details = element("details");
      details.open = true;
      details.append(element("summary", "", "Along the pipe"), table);
      output.append(details);
    }
  }
  var pressed = false;
  function calculate() {
    pressed = true;
    for (const e of all("[aria-invalid]")) e.removeAttribute("aria-invalid");
    const { input, errors, fields } = read();
    for (const id of fields) $(id).setAttribute("aria-invalid", "true");
    draw(errors.length ? { ok: false, errors } : solve(input), input);
  }
  function clearResults() {
    title.textContent = "Results";
    const prompt = pressed ? "The inputs changed. Press Calculate for new results." : "Fill in the blank boxes, then press Calculate.";
    if (output.textContent !== prompt) output.replaceChildren(element("p", "waiting", prompt));
    $(SOLVED_FIELD[mode()]).value = "";
    delete $(SOLVED_FIELD[mode()]).dataset.solved;
  }
  var REACTIONS = {
    "solve-for": chooseMode,
    fluid: chooseFluid,
    "fluid-type": chooseType,
    material: chooseMaterial,
    size: () => chooseSize(),
    wall: choosePipe,
    soil: () => {
      if (value("soil") !== "custom") $("soil-k").value = Number(value("soil")).toFixed(2);
    }
  };
  form.addEventListener("input", (e) => {
    const id = e.target.id;
    if (id === "flow") typedFlow[isGas() ? "gas" : "liquid"] = value("flow");
    if (isOwnPipe() && id === "inside-diameter") typedPipe.diameter = value(id);
    if (isOwnPipe() && id === "roughness") typedPipe.roughness = value(id);
    if (id === "overall-u") typedU[isOwnPipe() ? "own" : "list"] = value(id);
    if (id === "own-u" && checked(id)) typedU.list ||= value("overall-u");
    if (e.target.tagName === "SELECT") {
      REACTIONS[id]?.();
    }
    if (id === "property" && value("fluid-type") === "") $("fluid-type").value = "custom";
    typedProperty[fluid()] = { type: value("fluid-type"), value: value("property") };
    arrange();
    clearResults();
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    calculate();
    if (matchMedia("(max-width: 900px)").matches) title.closest("section").scrollIntoView({ block: "start" });
  });
  fill("material", [...Object.keys(MATERIALS).map((m) => [MATERIALS[m].label, m]), ["Enter your own diameter", "own"]]);
  fill("soil", [...SOILS.map((s) => [`${s.label} (${s.k.toFixed(2)})`, String(s.k)]), ["Custom", "custom"]], "0.4");
  chooseMaterial();
  chooseFluid();
  chooseMode();
  arrange();
  clearResults();
})();
