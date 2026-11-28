/** Fake Open-Meteo: smooth analytic fields, land (lat>46 && lon>-10) null for marine, km/h currents. */
export function fakeOpenMeteo(calls: string[] = []) {
  return async (url: string) => {
    calls.push(url);
    const u = new URL(url);
    const lats = u.searchParams.get('latitude')!.split(',').map(Number);
    const lons = u.searchParams.get('longitude')!.split(',').map(Number);
    const vars = u.searchParams.get('hourly')!.split(',');
    const marine = u.hostname.startsWith('marine');
    const t0 = Date.UTC(2026, 10, 27, 0); // 27 Nov 00:00Z, 6 days of hours
    const time = Array.from({ length: 144 }, (_, h) => new Date(t0 + h * 3600_000).toISOString().slice(0, 16));
    const body = lats.map((lat, k) => {
      const lon = lons[k];
      const land = lat > 46 && lon > -10;
      const hourly: any = { time };
      for (const v of vars) {
        hourly[v] = time.map((_, h) => {
          if (marine && land) return null;
          const ph = h / 24;
          switch (v) {
            case 'wind_speed_10m': return 8 + 10 * Math.abs(Math.sin((lat + ph * 3) / 12)) + 3 * Math.cos(lon / 15);
            case 'wind_direction_10m': return (60 + lat * 2 + ph * 10) % 360;
            case 'wind_gusts_10m': return 12 + 12 * Math.abs(Math.sin((lat + ph * 3) / 12));
            case 'pressure_msl': return 1015 + 10 * Math.sin(lat / 8) * Math.cos((lon + ph * 5) / 18);
            case 'wave_height': return 1 + 2 * Math.abs(Math.sin(lat / 14)) + 0.3 * Math.sin(ph);
            case 'wave_direction': return (40 + lat) % 360;
            case 'wave_period': return 6 + lat / 10;
            case 'swell_wave_height': return 0.8 + Math.abs(Math.cos(lon / 20));
            case 'swell_wave_direction': return (320 + lat / 2) % 360;
            case 'swell_wave_period': return 8 + lon / 40 + 4;
            case 'sea_surface_temperature': return 30 - lat * 0.4;
            case 'ocean_current_velocity': return 1.8 + 3 * Math.sin(lon / 10); // km/h
            case 'ocean_current_direction': return 270 + 20 * Math.sin(lat / 10);
          }
          return 0;
        });
      }
      return { latitude: lat, longitude: lon, hourly };
    });
    return { status: 200, json: async () => body };
  };
}

