import { randomUUID } from "node:crypto";

export function createDeviceGallery() {
  const prior = new Map();
  return function collapse(live, records, identities, active = new Set(), preferred = "") {
    const groups = new Map();
    const output = [];
    for (const d of live) {
      const fingerprint = identities.get(d.serial);
      if (d.platform !== "android" || !d.connected || !fingerprint) {
        output.push({...d});
        continue;
      }
      if (!groups.has(fingerprint)) groups.set(fingerprint, []);
      groups.get(fingerprint).push(d);
    }
    const byId = new Map();
    for (const [fingerprint, rows] of groups) {
      const old = prior.get(fingerprint);
      const bySerial = serial => rows.find(d => d.serial === serial);
      const chosen = bySerial(preferred) ?? rows.find(d => active.has(d.serial) && d.serial === old?.serial)
        ?? rows.find(d => active.has(d.serial)) ?? bySerial(old?.serial)
        ?? [...rows].sort((a,b) => Number(!!b.disconnectable) - Number(!!a.disconnectable)
          || a.serial.localeCompare(b.serial))[0];
      const record = records.find(r => r.fingerprint === fingerprint);
      const galleryKey = old?.galleryKey ?? (record ? `wireless:${record.host}` : `device:${randomUUID()}`);
      prior.set(fingerprint, {serial: chosen.serial, galleryKey});
      if (prior.size > 128) prior.delete(prior.keys().next().value);
      const card = {...chosen, galleryKey};
      byId.set(fingerprint, card);
      output.push(card);
    }
    const remembered = new Set();
    for (const r of records) {
      if (r.fingerprint && remembered.has(r.fingerprint)) continue;
      if (r.fingerprint) remembered.add(r.fingerprint);
      const address = `${r.host}:${r.port}`;
      const matches = d => d.platform === "android" && (d.serial === r.lastSerial || d.serial === address);
      const match = byId.get(r.fingerprint) ?? output.find(d => matches(d)
        && (!r.fingerprint || !d.connected || identities.get(d.serial) === r.fingerprint));
      const galleryKey = prior.get(r.fingerprint)?.galleryKey ?? `wireless:${r.host}`;
      const meta = {reconnectHost: r.host, lastEndpoint: address, galleryKey};
      // A live identity conflict must never inherit another device's reconnect record.
      if (match) {
        Object.assign(match, meta);
        if (!match.connected) Object.assign(match, r.metadata, {ipAddress:r.host});
      } else if (!output.some(matches)) {
        output.push({...r.metadata, ...meta, serial:r.lastSerial || address, connected:false,
          displayName:r.metadata?.displayName || address, ipAddress:r.host, platform:"android",
          state:"offline", rememberedOffline:true});
      }
      for (let i=output.length-1; i>=0; i--)
        if (match && output[i] !== match && !output[i].connected && matches(output[i])) output.splice(i,1);
    }
    return output;
  };
}
