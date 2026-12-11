#pragma once
// Made-up BMS and controller readings for test builds on the desk (no BMS, no controller attached).
//
// Only a test build calls tick(): esphome -s test_mode 1 -s db_root /test ... (see README "Test builds").
// The readings go through the real path from there on: the flash rings, the upload batches and Firebase
// (under db_root, so the test data can be deleted). Values follow a day curve in the board's local time so
// the dashboard charts look like a real day; the test rate (test_sample_ms) is faster than the real 30/60 s.
//
// Called from ESPHome's main loop only.

#include <cmath>
#include <cstdint>
#include <ctime>
#include "flash_log.h"
#include "srne.h"
#include "telemetry_buffer.h"

namespace test_source {

static const int32_t LOCAL_OFFSET_S = 6 * 3600;  // UTC+6: daylight between 06:00 and 18:00 local

static uint32_t n_bms = 0, n_ctrl = 0;

// Solar power for a time of day: a half sine from 06:00 to 18:00, 0 at night
inline float solar_w(uint32_t ts) {
  const float h = (float) ((ts + LOCAL_OFFSET_S) % 86400) / 3600.0f;
  return (h > 6.0f && h < 18.0f) ? 380.0f * sinf((h - 6.0f) / 12.0f * (float) M_PI) : 0.0f;
}
inline float load_w(uint32_t ts) {
  const float h = (float) ((ts + LOCAL_OFFSET_S) % 86400) / 3600.0f;
  return 55.0f + 25.0f * sinf(h / 24.0f * 2.0f * (float) M_PI) + (float) (ts % 7);
}

inline telemetry::Record bms(uint32_t ts) {
  const float net_w = solar_w(ts) - load_w(ts);
  const float soc = 65.0f + 20.0f * sinf((float) ((ts + LOCAL_OFFSET_S) % 86400) / 86400.0f * 2.0f * (float) M_PI - 1.6f);
  const float volts = 12.9f + soc * 0.007f + (net_w > 0 ? 0.25f : 0.0f);
  telemetry::Record r{};
  r.ts = ts;
  r.total_mv = (uint16_t) lroundf(volts * 1000.0f);
  r.current_10ma = (int16_t) lroundf(net_w / volts * 100.0f);
  for (int c = 0; c < 4; c++) r.cell_mv[c] = (uint16_t) (r.total_mv / 4 + (c * 3 + ts % 5) - 4);
  r.capacity_10mah = (uint16_t) lroundf(soc * 1.0f * 100.0f);  // 100 Ah pack
  r.soc = (uint8_t) lroundf(soc);
  r.balancing_ma = 0;
  r.temp_dc[0] = (int16_t) (300 + (ts / 60) % 40);
  r.temp_dc[1] = (int16_t) (270 + (ts / 90) % 30);
  r.temp_dc[2] = telemetry::NO_VALUE;
  r.flags = telemetry::DISCHARGING | (net_w > 0 ? telemetry::CHARGING : 0);
  return r;
}

inline srne::Record ctrl(uint32_t ts) {
  const float pv = solar_w(ts), load = load_w(ts);
  srne::Record c{};
  c.ts = ts;
  c.batt_dv = 132;
  c.charge_ca = (uint16_t) lroundf(pv / 13.2f * 100.0f);
  c.soc = 70;
  c.ctrl_temp = 31;
  c.batt_temp = 27;
  c.load_dv = 132;
  c.load_ca = (uint16_t) lroundf(load / 13.2f * 100.0f);
  c.load_w = (uint16_t) lroundf(load);
  c.pv_dv = pv > 0 ? 178 : 20;
  c.pv_ca = (uint16_t) lroundf(pv / 17.8f * 100.0f);
  c.pv_w = (uint16_t) lroundf(pv);
  c.status = (uint16_t) (0x8000 | (pv > 0 ? 2 : 0));  // load on, MPPT stage while the sun is up
  c.faults = 0;
  return c;
}

// One BMS reading and one controller reading into the flash rings. Returns false without a real clock.
inline bool tick() {
  const time_t now = ::time(nullptr);
  if (now < 1700000000) return false;
  const uint32_t ts = (uint32_t) now;
  telemetry::push(bms(ts));
  n_bms++;
  uint8_t p[flog::PAYLOAD] = {};
  const srne::Record c = ctrl(ts);
  memcpy(p, &c, sizeof(c));
  flog::controller.push(p);
  n_ctrl++;
  srne::last_ok_ms = srne::now_ms();  // the dashboard shows the controller as answering
  return true;
}

}  // namespace test_source
