"""
╔══════════════════════════════════════════════════════════════════╗
║   Parabolic Trough Solar Receiver Analyzer  ·  Flask Backend    ║
║   Run:  python app.py   →   opens http://localhost:5000         ║
╚══════════════════════════════════════════════════════════════════╝

Direct Python port of the C simulation. Every formula, constant, and
iteration step matches the original C code exactly.

API Endpoints
─────────────
GET  /                      Serve the web portal
POST /api/calculate         Single operating-point simulation
POST /api/sweep             Server-side parameter sweep (31 points)
POST /api/compare           Side-by-side comparison of two configs
GET  /api/fluid_properties  Syltherm-800 curves 300–650 K
GET  /api/health            Health check
"""

import math
import os
import threading
import webbrowser
from flask import Flask, render_template, jsonify, request

# ── Flask app: standard structure (templates/ + static/) ──────────
app = Flask(__name__)           # NO custom static_folder override

# ══════════════════════════════════════════════════════════════════
# PHYSICAL CONSTANTS  (from C #defines)
# ══════════════════════════════════════════════════════════════════
PI               = math.pi
STEFAN_BOLTZMANN = 5.67e-8      # W/m² K⁴
SUN_TEMP         = 5770.0       # K   (Petela exergy formulation)
AMBIENT_TEMP     = 300.0        # K
OPTICAL_EFF      = 0.755        # –
EMIS_ABSORBER    = 0.095        # selective coating
EMIS_GLASS       = 0.86         # borosilicate glass
ITER_MAX         = 100
TOL              = 1e-6

# ══════════════════════════════════════════════════════════════════
# SYLTHERM-800 PROPERTY TABLE  (from C source, 300–650 K every 50 K)
#   columns: k [W/m·K], rho [kg/m³], cp [J/kg·K], mu [Pa·s]
# ══════════════════════════════════════════════════════════════════
SYL_T = [300, 350, 400, 450, 500, 550, 600, 650]
SYL_TABLE = [
    {"k": 0.1337, "rho": 929.0, "cp": 1620, "mu": 0.00975},
    {"k": 0.1243, "rho": 884.5, "cp": 1706, "mu": 0.00411},
    {"k": 0.1149, "rho": 840.3, "cp": 1791, "mu": 0.00222},
    {"k": 0.1055, "rho": 794.8, "cp": 1876, "mu": 0.00133},
    {"k": 0.0961, "rho": 747.2, "cp": 1962, "mu": 0.00084},
    {"k": 0.0867, "rho": 696.2, "cp": 2047, "mu": 0.00056},
    {"k": 0.0773, "rho": 640.0, "cp": 2133, "mu": 0.00039},
    {"k": 0.0679, "rho": 577.7, "cp": 2218, "mu": 0.00029},
]


def get_props(temp):
    """Linear interpolation of Syltherm-800 at temperature T [K]."""
    if temp <= SYL_T[0]:  return dict(SYL_TABLE[0])
    if temp >= SYL_T[7]:  return dict(SYL_TABLE[7])
    for i in range(7):
        if SYL_T[i] <= temp <= SYL_T[i + 1]:
            r = (temp - SYL_T[i]) / (SYL_T[i + 1] - SYL_T[i])
            return {
                k: SYL_TABLE[i][k] + r * (SYL_TABLE[i + 1][k] - SYL_TABLE[i][k])
                for k in ("k", "rho", "cp", "mu")
            }
    return dict(SYL_TABLE[7])


# ══════════════════════════════════════════════════════════════════
# MAIN SIMULATION ENGINE  (mirrors calculate_parameters() in C)
# ══════════════════════════════════════════════════════════════════
def calculate(p):
    """
    Full thermal-hydraulic-exergy simulation of the PTC receiver.

    Parameters
    ──────────
    D_ri, D_ro, L    : receiver tube inner/outer diameter [m], length [m]
    D_gi, D_go       : glass envelope inner/outer diameter [m]
    m_dot            : mass flow rate [kg/s]
    T_in             : fluid inlet temperature [K]
    G_b              : beam solar irradiance [W/m²]
    wind_speed       : ambient wind speed [m/s]

    Returns all 12 original C outputs + 9 derived engineering metrics.
    """
    D_ri, D_ro, L = p["D_ri"], p["D_ro"], p["L"]
    D_gi, D_go     = p["D_gi"], p["D_go"]
    m_dot, T_in    = p["m_dot"], p["T_in"]
    G_b, wind      = p["G_b"], p["wind_speed"]

    T_ro = T_in + 50.0          # initial guess for absorber outer temperature
    T_gi = AMBIENT_TEMP + 20.0  # initial guess for glass inner temperature
    fp   = get_props((T_in + T_ro) / 2)

    Re = f = Pr = Nu = h_conv = deltaP = velocity = Br = 0.0
    Q_conv = Q_rad = Q_total = 0.0
    iter_used = 0

    # ── Picard iteration on T_ro and T_gi ─────────────────────────
    for it in range(ITER_MAX):
        iter_used = it + 1
        fp = get_props((T_in + T_ro) / 2)

        # 1. Reynolds number
        Re = (4.0 * m_dot) / (PI * D_ri * fp["mu"])

        # 2. Friction factor  (Petukhov, 1970)
        f = (1.82 * math.log10(Re) - 1.64) ** (-2)

        # 3. Prandtl number & Nusselt number  (Gnielinski, 1976)
        Pr = (fp["mu"] * fp["cp"]) / fp["k"]
        Nu = (f / 8.0) * (Re - 1000.0) * Pr / (
             1.0 + 12.7 * math.sqrt(f / 8.0) * (Pr ** 0.6667 - 1.0))

        # 4. Internal convective HTC
        h_conv = Nu * fp["k"] / D_ri

        # 5. Bulk velocity & pressure drop  (Darcy-Weisbach)
        velocity = m_dot / (fp["rho"] * PI / 4.0 * D_ri ** 2)
        deltaP   = f * (L / D_ri) * 0.5 * fp["rho"] * velocity ** 2

        # 6. Brinkman number  (viscous dissipation measure)
        Br = (fp["mu"] * velocity ** 2) / (fp["k"] * (T_ro - T_in))

        # 7. External convective loss  (wind correlation)
        h_wind = 4.0 * wind ** 0.58 * D_go ** (-0.42)
        Q_conv = h_wind * PI * D_go * (T_gi - AMBIENT_TEMP)

        # 8. Radiative loss  (receiver ↔ glass, Stefan-Boltzmann)
        Q_rad = (STEFAN_BOLTZMANN * PI * D_ro * (T_ro ** 4 - T_gi ** 4)) / (
                 1.0 / EMIS_ABSORBER + (1.0 - EMIS_GLASS) / EMIS_GLASS * (D_ro / D_gi))
        Q_total = Q_conv + Q_rad

        # 9. Energy balance  →  new T_ro
        Q_solar_eff  = G_b * L * (D_go * 5.0) * OPTICAL_EFF
        T_ro_new     = T_in + (Q_solar_eff - Q_total) / (m_dot * fp["cp"])

        if abs(T_ro_new - T_ro) < TOL:
            T_ro = T_ro_new
            break
        T_ro = T_ro_new
        T_gi = AMBIENT_TEMP + 0.25 * (T_ro - AMBIENT_TEMP)

    # ── Post-processing ────────────────────────────────────────────
    W_aperture    = D_go * 5.0                           # m  (aperture width)
    Q_solar_total = G_b * L * W_aperture                 # W  (total solar on aperture)
    Q_absorbed    = Q_solar_total * OPTICAL_EFF          # W  (optically absorbed)
    Q_useful      = m_dot * fp["cp"] * (T_ro - T_in)    # W  (heat to fluid)

    thermal_eff   = Q_useful / Q_solar_total             # –
    exergy_in     = Q_solar_total * (
                        1.0
                        - (4.0 / 3.0) * (AMBIENT_TEMP / SUN_TEMP)
                        + (AMBIENT_TEMP / SUN_TEMP) ** 4 / 3.0
                    )
    exergy_out    = Q_useful * (1.0 - AMBIENT_TEMP / ((T_in + T_ro) / 2.0))
    exergy_eff    = exergy_out / exergy_in

    # ── Derived engineering metrics (new) ─────────────────────────
    Pe            = Re * Pr                              # Peclet number
    St            = Nu / (Re * Pr)                       # Stanton number
    q_flux        = Q_absorbed / (PI * D_ro * L)         # W/m²  absorber heat flux
    W_pump        = m_dot * deltaP / fp["rho"]           # W     pump power
    delta_T       = T_ro - T_in                          # K     temperature rise
    CR            = W_aperture / (PI * D_ro)             # –     concentration ratio
    T_film        = (T_in + T_ro) / 2.0                  # K     mean fluid temperature
    Q_optical_loss= Q_solar_total - Q_absorbed           # W     optical loss

    # Flow regime classification
    if Re < 2300:
        flow_regime = "Laminar"
    elif Re < 10000:
        flow_regime = "Transitional"
    else:
        flow_regime = "Turbulent"

    # Gnielinski correlation validity check
    gnielinski_ok = (0.5 <= Pr <= 2000) and (3000 <= Re <= 5e6)

    return {
        # ── Original 12 C-code outputs ───────────────────────────
        "h_conv":       h_conv,
        "Nu":           Nu,
        "deltaP":       deltaP,
        "f":            f,
        "Re":           Re,
        "Br":           Br,
        "Q_conv":       Q_conv,
        "Q_rad":        Q_rad,
        "Q_total":      Q_total,
        "T_ro":         T_ro,
        "thermal_eff":  thermal_eff * 100.0,
        "exergy_eff":   exergy_eff  * 100.0,
        # ── Extra outputs ────────────────────────────────────────
        "T_gi":         T_gi,
        "Q_solar_total":Q_solar_total,
        "Q_absorbed":   Q_absorbed,
        "Q_useful":     Q_useful,
        "Q_optical_loss":Q_optical_loss,
        "iter_used":    iter_used,
        "velocity":     velocity,
        "Pr":           Pr,
        # ── Derived metrics ──────────────────────────────────────
        "Pe":           Pe,
        "St":           St,
        "q_flux":       q_flux,
        "W_pump":       W_pump,
        "delta_T":      delta_T,
        "CR":           CR,
        "T_film":       T_film,
        "W_aperture":   W_aperture,
        "flow_regime":  flow_regime,
        "gnielinski_ok":gnielinski_ok,
        # ── Fluid film properties ─────────────────────────────────
        "fp_k":  fp["k"],
        "fp_rho":fp["rho"],
        "fp_cp": fp["cp"],
        "fp_mu": fp["mu"],
    }


def validate_inputs(p):
    """Return (ok: bool, error_msg: str)."""
    required = ["D_ri", "D_ro", "L", "D_gi", "D_go",
                "m_dot", "T_in", "G_b", "wind_speed"]
    for k in required:
        if k not in p:
            return False, f"Missing parameter: {k}"
        try:
            p[k] = float(p[k])
        except (TypeError, ValueError):
            return False, f"'{k}' must be a number."
        if not math.isfinite(p[k]):
            return False, f"'{k}' must be a finite number."

    if p["D_ri"] >= p["D_ro"]:
        return False, "Receiver inner diameter must be less than outer diameter."
    if p["D_gi"] >= p["D_go"]:
        return False, "Glass inner diameter must be less than outer diameter."
    if p["D_ro"] >= p["D_gi"]:
        return False, "Receiver outer diameter must be less than glass inner diameter."
    if p["m_dot"] <= 0:
        return False, "Mass flow rate must be positive."
    if p["L"] <= 0:
        return False, "Receiver length must be positive."
    if p["G_b"] <= 0:
        return False, "Solar irradiance must be positive."
    if p["T_in"] < 250 or p["T_in"] > 700:
        return False, "Inlet temperature must be between 250 K and 700 K."
    if p["wind_speed"] < 0:
        return False, "Wind speed cannot be negative."
    return True, None


# ══════════════════════════════════════════════════════════════════
# FLASK ROUTES
# ══════════════════════════════════════════════════════════════════

@app.route("/")
def index():
    return render_template("index.html")      # templates/index.html


@app.route("/api/calculate", methods=["POST"])
def api_calculate():
    try:
        params = request.get_json(force=True, silent=True) or {}
        ok, err = validate_inputs(params)
        if not ok:
            return jsonify({"error": err}), 400
        return jsonify(calculate(params))
    except Exception as e:
        return jsonify({"error": f"Calculation failed: {e}"}), 500


@app.route("/api/sweep", methods=["POST"])
def api_sweep():
    try:
        body   = request.get_json(force=True, silent=True) or {}
        base   = {k: float(v) for k, v in body.get("base", {}).items()}
        var    = body.get("variable")
        v_min  = float(body.get("min",   0))
        v_max  = float(body.get("max",   1))
        steps  = int(body.get("steps", 30))

        allowed = ["m_dot","G_b","T_in","wind_speed","L","D_ri","D_ro","D_gi","D_go"]
        if var not in allowed:
            return jsonify({"error": f"Invalid sweep variable: {var}"}), 400

        rows = []
        for i in range(steps + 1):
            x = v_min + (v_max - v_min) * (i / steps)
            inp = {**base, var: x}
            ok, _ = validate_inputs(inp)
            if not ok:
                continue
            try:
                r = calculate(inp)
                rows.append({
                    "x":           x,
                    "thermal_eff": r["thermal_eff"],
                    "exergy_eff":  r["exergy_eff"],
                    "T_ro":        r["T_ro"],
                    "h_conv":      r["h_conv"],
                    "Nu":          r["Nu"],
                    "Q_conv":      r["Q_conv"],
                    "Q_rad":       r["Q_rad"],
                    "Q_total":     r["Q_total"],
                    "Re":          r["Re"],
                    "deltaP":      r["deltaP"],
                    "W_pump":      r["W_pump"],
                    "q_flux":      r["q_flux"],
                })
            except (ValueError, ZeroDivisionError, OverflowError):
                continue
        return jsonify({"variable": var, "data": rows})
    except Exception as e:
        return jsonify({"error": f"Sweep failed: {e}"}), 500


@app.route("/api/compare", methods=["POST"])
def api_compare():
    """Run two configurations and return both results for side-by-side view."""
    try:
        body    = request.get_json(force=True, silent=True) or {}
        configs = body.get("configs", [])
        if len(configs) != 2:
            return jsonify({"error": "Provide exactly 2 configurations."}), 400
        results = []
        for cfg in configs:
            cfg = {k: float(v) for k, v in cfg.items()}
            ok, err = validate_inputs(cfg)
            if not ok:
                results.append({"error": err})
            else:
                results.append(calculate(cfg))
        return jsonify({"results": results})
    except Exception as e:
        return jsonify({"error": f"Comparison failed: {e}"}), 500


@app.route("/api/fluid_properties")
def api_fluid_properties():
    Ts    = list(range(300, 651, 5))
    props = [get_props(T) for T in Ts]
    return jsonify({
        "temperatures": Ts,
        "k":   [p["k"]   for p in props],
        "rho": [p["rho"] for p in props],
        "cp":  [p["cp"]  for p in props],
        "mu":  [p["mu"]  for p in props],
    })


@app.route("/api/health")
def api_health():
    return jsonify({"status": "ok"})


# ══════════════════════════════════════════════════════════════════
# ENTRY POINT
# ══════════════════════════════════════════════════════════════════
if __name__ == "__main__":
    port  = int(os.environ.get("PORT", 5000))
    url   = f"http://localhost:{port}"

    # Auto-open browser after server starts (local use only)
    def _open():
        import time; time.sleep(1.2)
        webbrowser.open_new(url)
    threading.Thread(target=_open, daemon=True).start()

    print(f"\n  ┌────────────────────────────────────────────┐")
    print(f"  │  Parabolic Trough Analyzer                 │")
    print(f"  │  Opening → {url}             │")
    print(f"  │  Press Ctrl+C to stop                      │")
    print(f"  └────────────────────────────────────────────┘\n")
    app.run(host="0.0.0.0", port=port, debug=False)
