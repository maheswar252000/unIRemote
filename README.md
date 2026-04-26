# 📡 IR Cloud — Smart Remote Control System

Control any IR appliance (AC, TV, Fan…) from anywhere via the internet.

## Architecture

```
  [Physical Remote]
        ↓ (IR beam)
  [NodeMCU + IR Receiver]  ←→  WebSocket  ←→  [Node.js Server]  ←→  [Your Browser]
        ↑ (IR beam)
  [AC / Appliance]
```

---

## 🛠 Step 1 — Google OAuth Setup

1. Go to https://console.cloud.google.com
2. Create a new project (e.g. "IR Cloud")
3. Enable **Google+ API** (or People API)
4. APIs & Services → **Credentials** → Create **OAuth 2.0 Client ID**
   - Application type: **Web application**
   - Authorised redirect URIs:
     - `http://localhost:3000/auth/google/callback` (for local)
     - `https://your-domain.com/auth/google/callback` (for production)
5. Copy **Client ID** and **Client Secret**

---

## 🛠 Step 2 — Server Setup

```bash
# Clone / extract the project
cd IRCloud

# Install dependencies
npm install

# Create .env from example
cp .env.example .env

# Edit .env — fill in your Google credentials
nano .env

# Start the server
npm start
```

Open browser → `http://localhost:3000`

---

## 🛠 Step 3 — NodeMCU Setup

### Arduino Libraries (Library Manager):
1. **IRremoteESP8266** by crankyoldgit
2. **WebSockets** by Markus Sattler (arduinoWebSockets)
3. **ArduinoJson** by Benoit Blanchon v6+

### Wiring:
| Component              | NodeMCU Pin   |
|------------------------|---------------|
| IR Receiver OUT (VS1838B) | D5 (GPIO14) |
| IR LED Anode + 100Ω    | D2 (GPIO4)    |
| Both VCC               | 3.3V          |
| Both GND               | GND           |

> **Tip:** Use a 2N2222 transistor to drive the IR LED for longer range (up to 8m).

### Edit the sketch:
Open `nodemcu/NodeMCU_IR_Cloud.ino` and fill in:

```cpp
#define WIFI_SSID   "Your_WiFi_Name"
#define WIFI_PASS   "Your_WiFi_Password"
#define SERVER_HOST "192.168.1.100"   // Your server's local IP
#define SERVER_PORT 3000
#define API_KEY     "PASTE_FROM_DASHBOARD"
```

Upload to NodeMCU → open Serial Monitor at 115200 baud.

---

## 🚀 Step 4 — Using the App

### One-time: Create a Remote
1. Sign in with Google at `http://localhost:3000`
2. Click **＋ Add IR Remote** → Name it → choose device type
3. Copy the shown **API Key** → paste into NodeMCU sketch
4. Upload sketch → remote shows **🟢 Online** in dashboard

### Capture IR Signals
1. Tap **📡 READ MODE: OFF** → it turns orange (READ MODE ON)
2. Tap a button on dashboard (e.g. **ON**) → it pulses orange
3. Point your physical remote at the IR receiver → press the button
4. Button turns **green** ✓ automatically and read mode disables
5. Repeat for each button

### Control Your Appliance
1. Ensure READ MODE is OFF (trigger mode)
2. Tap any green button → IR signal fires instantly via NodeMCU
3. Works from anywhere in the world! 🌍

---

## ☁️ Deploy to Production (Railway.app — Free)

```bash
# Install Railway CLI
npm i -g @railway/cli

# Login and deploy
railway login
railway init
railway up

# Set environment variables in Railway dashboard:
# GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, SESSION_SECRET, BASE_URL
```

Update NodeMCU sketch:
```cpp
#define SERVER_HOST "your-app.railway.app"
#define SERVER_PORT 80
```

---

## 📁 File Structure

```
IRCloud/
├── server.js          — Node.js backend (Auth + REST API + WebSocket)
├── package.json
├── .env.example       — Copy to .env and fill credentials
├── ircloud.db         — SQLite DB (auto-created on first run)
├── public/
│   └── index.html     — Frontend dashboard SPA
└── nodemcu/
    └── NodeMCU_IR_Cloud.ino  — ESP8266 firmware
```

---

## 🔧 Troubleshooting

| Problem | Fix |
|---|---|
| "Invalid API key" in Serial | API_KEY in sketch must match dashboard exactly |
| Remote shows Offline | Check SERVER_HOST IP, ensure server is running |
| IR not captured | Check VS1838B is on D5, power is 3.3V |
| Signal sent but AC doesn't respond | Add 2N2222 transistor driver, reduce distance |
| Google login fails | Check redirect URI matches in Google Console |
