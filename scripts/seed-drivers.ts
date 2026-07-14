/**
 * scripts/seed-drivers.ts
 *
 *   npm run seed              # 10 drivers around Koramangala
 *   DRIVERS=50 npm run seed
 *
 * Registers drivers and starts a heartbeat so they stay fresh in the geo index
 * (a driver whose last ping is older than DRIVER_STALE_AFTER_MS is not
 * dispatchable). Ctrl-C to stop.
 */
import axios from 'axios';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const COUNT = Number(process.env.DRIVERS ?? 10);
const CENTER = { lat: 12.9352, lng: 77.6245 };

const http = axios.create({ baseURL: BASE, validateStatus: () => true });

async function main() {
  const drivers: { id: string; lat: number; lng: number }[] = [];

  for (let i = 0; i < COUNT; i++) {
    const lat = CENTER.lat + (Math.random() - 0.5) * 0.02; // ~ +/- 1km
    const lng = CENTER.lng + (Math.random() - 0.5) * 0.02;
    const res = await http.post('/drivers', { name: `driver-${i + 1}`, lat, lng });
    if (res.status >= 300) throw new Error(JSON.stringify(res.data));
    drivers.push({ id: res.data.id, lat, lng });
    console.log(`${res.data.id}  driver-${i + 1}  ${lat.toFixed(5)},${lng.toFixed(5)}`);
  }

  console.log(`\n${drivers.length} drivers online. Heartbeating every 5s -- Ctrl-C to stop.`);

  setInterval(() => {
    drivers.forEach((d) => {
      // drift a few metres so "dynamic location updates" are actually exercised
      d.lat += (Math.random() - 0.5) * 0.0004;
      d.lng += (Math.random() - 0.5) * 0.0004;
      void http.post(`/drivers/${d.id}/location`, { lat: d.lat, lng: d.lng });
    });
  }, 5000);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
