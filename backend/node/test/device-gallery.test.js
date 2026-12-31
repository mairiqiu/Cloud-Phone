import assert from "node:assert/strict";
import { test } from "node:test";
import { createDeviceGallery } from "../src/services/device-gallery.js";
import { isWirelessAdbSerial, withConnectionType } from "../src/services/device-transport.js";

const a = {...withConnectionType({serial:"192.168.10.206:36393", connected:true}),platform:"android",model:"Honor"};
const b = {...withConnectionType({serial:"adb-test-random._adb-tls-connect._tcp", connected:true}),platform:"android",model:"Honor"};
const record = {host:"192.168.10.206",port:36393,lastSerial:a.serial,fingerprint:"verified",metadata:{model:"Honor"}};
const identities = new Map([[a.serial,"verified"],[b.serial,"verified"]]);

test("dedup keeps active/selected ADB transport and stable card across failover", () => {
  const gallery = createDeviceGallery();
  const first = gallery([a,b],[record],identities,new Set([b.serial]));
  assert.equal(first.length,1);
  assert.equal(first[0].serial,b.serial);
  assert.ok(!JSON.stringify(first).includes("verified"));
  assert.equal(gallery([a,b],[record],identities,new Set(),a.serial)[0].serial,a.serial);
  const offline = gallery([], [record,{...record,host:"192.168.10.207"}], new Map());
  assert.equal(offline.length,1);
  assert.equal(offline[0].rememberedOffline,true);
  assert.equal(offline[0].galleryKey,first[0].galleryKey);
  assert.equal(gallery([b],[record],identities)[0].galleryKey,first[0].galleryKey);
});

test("same model or missing identity is not proof; reused IP inherits no reconnect metadata", () => {
  const gallery = createDeviceGallery();
  const different = new Map([[a.serial,"another"],[b.serial,"verified"]]);
  assert.equal(gallery([a,b],[record],different).length,2);
  assert.equal(gallery([a],[record],different)[0].reconnectHost,undefined);
  assert.equal(gallery([a,b],[],new Map()).length,2);
});

test("mDNS classified as wireless without changing explicit disconnect semantics", () => {
  assert.equal(b.wireless,true);
  assert.equal(b.disconnectable,false);
  assert.equal(isWirelessAdbSerial(b.serial),false);
  assert.equal(a.disconnectable,true);
  assert.equal(withConnectionType({serial:"adb-test-random._adb-tls-pairing._tcp"}).wireless,false);
});
