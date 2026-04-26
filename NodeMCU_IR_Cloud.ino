/*
 * ╔══════════════════════════════════════════════════════════════╗
 * ║         IR CLOUD — NodeMCU ESP8266 Client Firmware           ║
 * ╠══════════════════════════════════════════════════════════════╣
 * ║  LIBRARIES (Arduino Library Manager):                        ║
 * ║   1. IRremoteESP8266   by crankyoldgit                       ║
 * ║   2. WebSockets        by Markus Sattler  (arduinoWebSockets)║
 * ║   3. ArduinoJson       by Benoit Blanchon  (v6+)             ║
 * ╠══════════════════════════════════════════════════════════════╣
 * ║  WIRING:                                                     ║
 * ║   IR Receiver (VS1838B) OUT → D5 (GPIO14)                    ║
 * ║   IR LED Anode + 100Ω      → D2 (GPIO4)                      ║
 * ║   Both VCC → 3.3V  |  GND → GND                             ║
 * ║   [Use 2N2222 driver transistor for longer IR range]         ║
 * ╠══════════════════════════════════════════════════════════════╣
 * ║  SETUP STEPS:                                                ║
 * ║   1. Fill WIFI_SSID, WIFI_PASS below                         ║
 * ║   2. Fill SERVER_HOST with your server IP / domain           ║
 * ║   3. Fill API_KEY from the IR Cloud dashboard                ║
 * ║   4. Upload to NodeMCU                                       ║
 * ║   5. Open dashboard → remote shows "Online"                  ║
 * ╚══════════════════════════════════════════════════════════════╝
 */

#include <Arduino.h>
#include <ESP8266WiFi.h>
#include <WebSocketsClient.h>
#include <IRrecv.h>
#include <IRsend.h>
#include <IRutils.h>
#include <ArduinoJson.h>

// ─── USER CONFIGURATION ───────────────────────────────────────
#define WIFI_SSID     "Your_WiFi_Name"          // ← Your home WiFi SSID
#define WIFI_PASS     "Your_WiFi_Password"       // ← Your home WiFi password
#define SERVER_HOST   "192.168.1.100"            // ← Your server IP or domain (no https://)
#define SERVER_PORT   3000                        // ← Server port (3000 default)
#define API_KEY       "YOUR_API_KEY_FROM_DASHBOARD" // ← Paste API key from IR Cloud
// ──────────────────────────────────────────────────────────────

#define IR_RECV_PIN   D5   // GPIO14
#define IR_SEND_PIN   D2   // GPIO4
#define RAWTICK       2    // µs per raw tick for ESP8266

// ─── OBJECTS ──────────────────────────────────────────────────
IRrecv         irrecv(IR_RECV_PIN, 1024, 15, true);
IRsend         irsend(IR_SEND_PIN);
WebSocketsClient webSocket;
decode_results   irResult;

// ─── STATE ────────────────────────────────────────────────────
bool     readMode       = false;
int      currentBtnId   = -1;
bool     wsConnected    = false;
uint32_t lastPing       = 0;
uint32_t lastReconnect  = 0;

// Raw storage for playback (512 timings max)
uint16_t rawBuf[512];
uint16_t rawLen = 0;

// ─── HELPERS ──────────────────────────────────────────────────
void setReadMode(bool enabled) {
  readMode = enabled;
  if (enabled) {
    irrecv.enableIRIn();
    Serial.println("[IR] Read Mode ON  → Receiver active");
  } else {
    irrecv.disableIRIn();
    currentBtnId = -1;
    Serial.println("[IR] Read Mode OFF → Receiver stopped");
  }
}

// Build comma-separated raw timing string from capture
String buildRawString(decode_results* res) {
  String s = "";
  s.reserve(res->rawlen * 5);
  for (uint16_t i = 1; i < res->rawlen; i++) {
    s += String((uint32_t)res->rawbuf[i] * RAWTICK);
    if (i < res->rawlen - 1) s += ',';
  }
  return s;
}

// Parse comma-separated timing string into rawBuf[]
uint16_t parseRawString(const String& s) {
  uint16_t count = 0;
  int      start = 0;
  while (start < (int)s.length() && count < 512) {
    int comma = s.indexOf(',', start);
    if (comma < 0) comma = s.length();
    rawBuf[count++] = (uint16_t)s.substring(start, comma).toInt();
    start = comma + 1;
  }
  return count;
}

// Send a JSON string over WebSocket
void wsSend(const String& json) {
  if (wsConnected) webSocket.sendTXT(json);
}

// ─── WEBSOCKET EVENTS ─────────────────────────────────────────
void wsEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {

    case WStype_CONNECTED:
      wsConnected = true;
      Serial.println("[WS] ✓ Connected to IR Cloud server");
      // Send a ping so server knows we're alive
      wsSend("{\"event\":\"ping\"}");
      break;

    case WStype_DISCONNECTED:
      wsConnected = false;
      Serial.println("[WS] ✗ Disconnected — will retry...");
      // Stop IR receiver to save power while offline
      if (readMode) irrecv.disableIRIn();
      break;

    case WStype_TEXT: {
      DynamicJsonDocument doc(8192);
      DeserializationError err = deserializeJson(doc, payload, length);
      if (err) { Serial.print("[JSON] Parse error: "); Serial.println(err.c_str()); break; }

      const char* cmd = doc["cmd"] | "";

      // ── READ MODE command ──────────────────────────────────
      if (strcmp(cmd, "readMode") == 0) {
        bool val   = doc["value"] | false;
        int  btnId = doc["button_id"] | -1;
        currentBtnId = btnId;
        setReadMode(val);
        Serial.printf("[Cmd]  readMode=%s  button_id=%d\n", val?"ON":"OFF", btnId);
      }

      // ── SEND IR command ───────────────────────────────────
      else if (strcmp(cmd, "send") == 0) {
        const char* rawStr = doc["raw_data"] | "";
        int         freq   = doc["freq"] | 38;

        if (strlen(rawStr) == 0) {
          Serial.println("[Cmd]  send: no raw_data");
          break;
        }

        rawLen = parseRawString(String(rawStr));
        Serial.printf("[IR]   Sending %d raw timings @ %d kHz\n", rawLen, freq);

        // Disable receiver while sending
        if (readMode) irrecv.disableIRIn();
        delay(10);
        irsend.sendRaw(rawBuf, rawLen, freq);
        delay(10);
        if (readMode) irrecv.enableIRIn();

        Serial.println("[IR]   ✓ Signal sent");
      }

      // ── PONG ──────────────────────────────────────────────
      else if (strcmp(cmd, "pong") == 0) {
        Serial.println("[WS]   pong ← server alive");
      }

      break;
    }

    case WStype_ERROR:
      Serial.println("[WS] Error received");
      break;

    default: break;
  }
}

// ─── SETUP ────────────────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  delay(300);

  Serial.println();
  Serial.println("╔═════════════════════════════════════╗");
  Serial.println("║    IR Cloud — NodeMCU Client         ║");
  Serial.println("╚═════════════════════════════════════╝");

  // Start IR sender
  irsend.begin();

  // Connect to WiFi
  Serial.printf("[WiFi] Connecting to %s", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) { delay(500); Serial.print('.'); }
  Serial.println();
  Serial.printf("[WiFi] ✓ Connected  IP: %s\n", WiFi.localIP().toString().c_str());

  // Connect WebSocket to server
  // URL: /ws?type=device&api_key=YOUR_API_KEY
  String path = "/ws?type=device&api_key=" + String(API_KEY);
  webSocket.begin(SERVER_HOST, SERVER_PORT, path);
  webSocket.onEvent(wsEvent);
  webSocket.setReconnectInterval(5000);   // retry every 5s if disconnected

  Serial.printf("[WS]   Connecting to ws://%s:%d%s\n", SERVER_HOST, SERVER_PORT, path.c_str());
}

// ─── MAIN LOOP ────────────────────────────────────────────────
void loop() {
  // Handle WebSocket
  webSocket.loop();

  // Ping server every 25 seconds to keep connection alive
  if (wsConnected && millis() - lastPing > 25000) {
    lastPing = millis();
    wsSend("{\"event\":\"ping\"}");
  }

  // ── IR Capture ──────────────────────────────────────────────
  if (readMode && currentBtnId > 0 && irrecv.decode(&irResult)) {

    Serial.println("\n[IR]   ── Signal Received ──");
    Serial.printf("[IR]   Protocol : %s\n", typeToString(irResult.decode_type).c_str());
    Serial.printf("[IR]   Bits     : %d\n", irResult.bits);
    Serial.printf("[IR]   RawLen   : %d\n", irResult.rawlen);

    // Build raw timing string (works with ANY protocol — Voltas, NEC, Samsung, etc.)
    String rawStr = buildRawString(&irResult);
    Serial.printf("[IR]   Raw data : %s...\n", rawStr.substring(0,60).c_str());

    // Send captured data to server
    DynamicJsonDocument doc(8192);
    doc["event"]     = "captured";
    doc["button_id"] = currentBtnId;
    doc["raw_data"]  = rawStr;
    doc["freq"]      = 38;
    doc["protocol"]  = typeToString(irResult.decode_type).c_str();

    String out;
    serializeJson(doc, out);
    wsSend(out);

    Serial.printf("[IR]   ✓ Sent to server (button_id=%d)\n\n", currentBtnId);

    currentBtnId = -1;  // clear — wait for next selection
    irrecv.resume();
  }
}

/*
 * ─────────────────────────────────────────────────────────────
 *  HOW THE SYSTEM WORKS
 * ─────────────────────────────────────────────────────────────
 *
 *  CAPTURE FLOW:
 *    1. Dashboard: Enable Read Mode (turns orange)
 *    2. Dashboard: Tap a button (e.g. "ON") — button pulses orange
 *    3. NodeMCU receives: {cmd:"readMode", value:true, button_id:5}
 *    4. Point physical remote at IR receiver → press button
 *    5. NodeMCU captures raw timing, sends to server:
 *       {event:"captured", button_id:5, raw_data:"500,250,...", freq:38}
 *    6. Server saves to DB, disables read mode
 *    7. Dashboard button turns green ✓
 *
 *  TRIGGER FLOW:
 *    1. Dashboard: Read Mode OFF (trigger mode active)
 *    2. Tap a green button on dashboard
 *    3. Browser → Server: {action:"send", button_id:5}
 *    4. Server → NodeMCU: {cmd:"send", raw_data:"500,250,...", freq:38}
 *    5. NodeMCU calls irsend.sendRaw() → IR LED fires → AC responds!
 *
 *  WORKS WITH ANY REMOTE:
 *    Uses raw timing capture — works with Voltas, Samsung, LG,
 *    Daikin, Hitachi, NEC, RC5, Sony, or any other IR protocol.
 *
 * ─────────────────────────────────────────────────────────────
 *  TROUBLESHOOTING
 * ─────────────────────────────────────────────────────────────
 *  NodeMCU not connecting → Check WIFI_SSID/PASS, SERVER_HOST
 *  Dashboard shows offline → Check API_KEY matches dashboard
 *  IR not sending → Add 2N2222 transistor driver to IR LED
 *  IR not capturing → Make sure receiver OUT is on D5 (GPIO14)
 *  "Parse error" in serial → Increase DynamicJsonDocument size
 * ─────────────────────────────────────────────────────────────
 */
