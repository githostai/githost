// deviceName (src/lib/device.ts): the name offered for the device a person turns notifications
// on from, checked against the user agents real devices send.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  browserWords,
  deviceName,
  isHandheld,
  nearWords,
} from "../src/lib/device.ts";

const UA = {
  // Safari on iOS 18, and the same phone's installed web app (no "Safari/" token).
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  iphoneApp:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  // iPadOS asks for desktop pages: a Mac's agent, with touch.
  ipad: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  // Chrome's reduced agent on Android: no model, "K".
  androidChrome:
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidTablet:
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  samsung:
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36",
  macChrome:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  windowsEdge:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
};

void test("phones and tablets by what they are: iPhone, iPad, Android phone", () => {
  assert.equal(deviceName(UA.iphone, true), "iPhone");
  assert.equal(deviceName(UA.iphoneApp, true), "iPhone");
  assert.equal(deviceName(UA.ipad, true), "iPad");
  assert.equal(deviceName(UA.androidChrome, true), "Android phone");
  assert.equal(deviceName(UA.androidTablet, true), "Android tablet");
});

void test("a browser is named where it tells devices apart: not Android's own Chrome", () => {
  assert.equal(
    deviceName(UA.samsung, true),
    "Android phone · Samsung Internet",
  );
  assert.equal(deviceName(UA.ipad, false), "Mac · Safari");
  assert.equal(deviceName(UA.macChrome, false), "Mac · Chrome");
  assert.equal(deviceName(UA.windowsEdge, false), "Windows · Edge");
});

void test("a browser signed in on, by what its agent alone says", () => {
  assert.equal(browserWords(UA.iphone), "Safari on iPhone");
  assert.equal(browserWords(UA.iphoneApp), "A browser on iPhone");
  // An iPad asks as a Mac does, so nothing here tells them apart.
  assert.equal(browserWords(UA.ipad), "Safari on Mac or iPad");
  assert.equal(browserWords(UA.androidChrome), "Chrome on Android");
  assert.equal(browserWords(UA.macChrome), "Chrome on Mac");
  assert.equal(browserWords(UA.windowsEdge), "Edge on Windows");
  assert.equal(
    browserWords(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1",
    ),
    "Chrome on iPhone",
  );
  assert.equal(browserWords("curl/8.7.1"), "A program (curl)");
  assert.equal(browserWords("<b>hi</b>"), "A program");
  assert.equal(browserWords(null), "A browser");
  assert.equal(isHandheld(UA.androidTablet), true);
  assert.equal(isHandheld(UA.macChrome), false);
  assert.equal(isHandheld(null), false);
});

void test("a place's country is written out, and one that isn't a country's is left as it came", () => {
  assert.equal(nearWords("Portland, US"), "Portland, United States");
  assert.equal(nearWords("DE"), "Germany");
  // Cloudflare's code for Tor.
  assert.equal(nearWords("T1"), "T1");
});
