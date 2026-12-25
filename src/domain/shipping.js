const EARTH_RADIUS_KM = 6371;

export function isInJabodetabek({ lat, lng }, shipping) {
  const b = shipping.jabodetabek;
  return lat >= b.latMin && lat <= b.latMax && lng >= b.lngMin && lng <= b.lngMax;
}

export function distanceKm(a, b) {
  const rad = (deg) => (deg * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h)) * 10) / 10;
}

// Hitung jarak tempuh jalan raya via Mapbox Directions API bila MAPBOX_TOKEN tersedia;
// fallback otomatis ke Haversine saat token kosong atau Mapbox gagal dijangkau.
// shortcut: tanpa cache jarak antar-koordinat; tambahkan cache LRU bila trafik checkout > 100/menit.
export async function resolveDrivingDistanceKm(
  { farmLat, farmLng, lat, lng },
  mapboxToken
) {
  if (mapboxToken) {
    try {
      const url =
        `https://api.mapbox.com/directions/v5/mapbox/driving/` +
        `${farmLng},${farmLat};${lng},${lat}` +
        `?overview=false&access_token=${encodeURIComponent(mapboxToken)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        const json = await res.json();
        const meters = json?.routes?.[0]?.distance;
        if (Number.isFinite(meters) && meters >= 0) {
          return {
            jarakKm: Math.round((meters / 1000) * 10) / 10,
            sumberJarak: 'mapbox',
          };
        }
      }
    } catch {
      // Fallback ke Haversine agar checkout tidak terblokir saat gangguan jaringan
    }
  }

  return {
    jarakKm: distanceKm({ lat: farmLat, lng: farmLng }, { lat, lng }),
    sumberJarak: 'haversine',
  };
}

export function calculateShippingFromDistance(
  { jarakKm, beratKg, metodeTerima, sumberJarak = 'haversine' },
  shipping
) {
  if (metodeTerima !== 'DIANTAR') {
    return {
      dalam_jabodetabek: true,
      jarak_km: 0,
      ongkir: 0,
      sumber_jarak: 'ambil_sendiri',
      keterangan: 'Ambil sendiri, gratis',
    };
  }

  const fmtKm = jarakKm.toLocaleString('id-ID', { maximumFractionDigits: 1 });
  if (jarakKm < shipping.gratisKm) {
    return {
      dalam_jabodetabek: true,
      jarak_km: jarakKm,
      ongkir: 0,
      sumber_jarak: sumberJarak,
      keterangan: `${fmtKm} km (di bawah ${shipping.gratisKm} km: gratis)`,
    };
  }

  const isMotor = beratKg <= shipping.batasMotorKg;
  const tarif = isMotor ? shipping.tarifMotor : shipping.tarifMobil;
  const ongkir = Math.round(jarakKm * tarif);
  return {
    dalam_jabodetabek: true,
    jarak_km: jarakKm,
    ongkir,
    sumber_jarak: sumberJarak,
    keterangan: `${fmtKm} km x Rp ${tarif.toLocaleString('id-ID')} (${isMotor ? 'motor' : 'mobil'})`,
  };
}

export function calculateShipping({ lat, lng, beratKg, metodeTerima }, shipping) {
  if (metodeTerima !== 'DIANTAR') {
    return calculateShippingFromDistance({ jarakKm: 0, beratKg, metodeTerima }, shipping);
  }
  if (!isInJabodetabek({ lat, lng }, shipping)) {
    return {
      dalam_jabodetabek: false,
      jarak_km: null,
      ongkir: null,
      keterangan: 'Pengiriman hanya tersedia di wilayah Jabodetabek.',
    };
  }
  const jarakKm = distanceKm(
    { lat: shipping.farmLat, lng: shipping.farmLng },
    { lat, lng }
  );
  return calculateShippingFromDistance(
    { jarakKm, beratKg, metodeTerima, sumberJarak: 'haversine' },
    shipping
  );
}

export async function calculateShippingAsync(
  { lat, lng, beratKg, metodeTerima },
  shipping,
  mapboxToken = ''
) {
  if (metodeTerima !== 'DIANTAR') {
    return calculateShippingFromDistance({ jarakKm: 0, beratKg, metodeTerima }, shipping);
  }
  if (!isInJabodetabek({ lat, lng }, shipping)) {
    return {
      dalam_jabodetabek: false,
      jarak_km: null,
      ongkir: null,
      keterangan: 'Pengiriman hanya tersedia di wilayah Jabodetabek.',
    };
  }
  const { jarakKm, sumberJarak } = await resolveDrivingDistanceKm(
    { farmLat: shipping.farmLat, farmLng: shipping.farmLng, lat, lng },
    mapboxToken
  );
  return calculateShippingFromDistance(
    { jarakKm, beratKg, metodeTerima, sumberJarak },
    shipping
  );
}
