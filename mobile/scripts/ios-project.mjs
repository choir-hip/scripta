// Edits to the generated iOS project's project.pbxproj, as text in and text
// out so they can be tested (ios-project.test.mjs). configure-ios.mjs reads
// and writes the file.
//
// The project is not only what `cap add ios` wrote: Xcode rewrites the file
// when a setting is changed in its editor. It then sorts each configuration's
// settings by name and quotes any value that is not a plain word (a path with
// a slash, for one), and a person may have given the app their own bundle
// identifier. So nothing here depends on the order of the settings, on
// whether a value is quoted, or on what the bundle identifier is.

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const unquote = (value) => (/^".*"$/.test(value) ? value.slice(1, -1) : value);

// One configuration's settings: `buildSettings = {` to the `};` at the same
// depth (a list inside it closes with `);`).
const CONFIGURATION = /(\t+)buildSettings = \{\n([\s\S]*?\n)\1\};/g;
const BUNDLE_ID_LINE = /^(\t+)PRODUCT_BUNDLE_IDENTIFIER = ("?)([^";\n]+)\2;\n/m;
// The UI-test target configure-ios.mjs adds (MIKE_UI_TESTS) is the only other
// target with a bundle identifier.
const isAppBundleId = (id) => !id.endsWith(".AppUITests");

/** The App target's bundle identifier, as the project has it. */
export function appBundleId(pbx) {
  const ids = new Set();
  for (const [, , body] of pbx.matchAll(CONFIGURATION)) {
    const id = BUNDLE_ID_LINE.exec(body)?.[3];
    if (id && isAppBundleId(id)) ids.add(id);
  }
  if (ids.size === 0) throw new Error("could not find the App target's build settings in project.pbxproj");
  if (ids.size > 1) {
    throw new Error(`the App target's configurations disagree on the bundle identifier: ${[...ids].join(", ")}`);
  }
  return [...ids][0];
}

/**
 * Gives every configuration of the App target each of `settings` (pairs of
 * name and value, written as the project file writes them) and the Mac in
 * its device family. A setting already there with the same value, quoted or
 * not, is left as it is; one with another value is replaced. Returns the
 * text unchanged when there is nothing to do.
 */
export function configureAppTarget(pbx, settings) {
  appBundleId(pbx);
  return pbx.replace(CONFIGURATION, (block, indent, body) => {
    const bundle = BUNDLE_ID_LINE.exec(body);
    if (!bundle || !isAppBundleId(bundle[3])) return block;
    const tabs = bundle[1];
    let next = body;
    for (const [name, value] of settings) {
      const line = new RegExp(`^\\t+${escape(name)} = (.*);\\n`, "m");
      const found = line.exec(next);
      if (found && unquote(found[1]) === unquote(value)) continue;
      const wanted = `${tabs}${name} = ${value};\n`;
      next = found ? next.replace(line, () => wanted) : next.replace(BUNDLE_ID_LINE, (id) => `${id}${wanted}`);
    }
    // The device family: iPhone, iPad and Mac (Optimize for Mac).
    next = next.replace(/^(\t+TARGETED_DEVICE_FAMILY = )"1,2";\n/m, '$1"1,2,6";\n');
    return next === body ? block : `${indent}buildSettings = {\n${next}${indent}};`;
  });
}

/** The UI-test target's id: fixed, so a second run finds it (MIKE_UI_TESTS). */
export const UI_TEST_TARGET_ID = "A1B2C3D4E5F60718293A4B05";

/**
 * Whether the project already has the UI-test target. configure-ios.mjs
 * writes a `MIKE_UI_TESTS` comment at the top of the file, which Xcode
 * removes when it re-saves; the target itself stays, under its fixed id.
 */
export function hasUiTestTarget(pbx) {
  return pbx.includes("MIKE_UI_TESTS") || pbx.includes(UI_TEST_TARGET_ID);
}

/**
 * What the app's Info.plist takes from the brand (packages/brand/brand.json):
 * the name under the icon and the URL scheme. Permission prompts (`NS*UsageDescription`)
 * stay free of any product name because iOS already shows the app name in the
 * prompt (`$(MIKE_DEVICE_NAME)` is a build setting: "iPhone", and "Mac" in the
 * Mac build).
 */
export function infoPlistBrand(brand) {
  const name = brand.name;
  if (typeof name !== "string" || !name.trim()) throw new Error("packages/brand/brand.json has no name");
  if (!/^[a-z][a-z0-9+.-]*$/.test(brand.urlScheme ?? "")) throw new Error(`invalid URL scheme: ${brand.urlScheme}`);
  return {
    displayName: name,
    usageDescriptions: {
      NSMicrophoneUsageDescription: "The microphone is used when you dictate a message or talk in voice mode.",
      NSSpeechRecognitionUsageDescription: "Speech recognition turns your dictation into text on this $(MIKE_DEVICE_NAME). The recording never leaves it.",
      NSCameraUsageDescription: "Used when you scan a document.",
      NSPhotoLibraryUsageDescription: "Opens your photo library when you choose a picture to attach.",
      NSPhotoLibraryAddUsageDescription: "Saves pictures to your photo library when you ask it to.",
    },
    urlScheme: brand.urlScheme,
  };
}

/** Export compliance declaration for non-exempt end-to-end encryption. */
export const IOS_ENCRYPTION_COMPLIANCE = Object.freeze({
  ITSAppUsesNonExemptEncryption: true,
});

/** Required background modes for audio read-aloud and silent/NSE push wakeups. */
export const IOS_BACKGROUND_MODES = Object.freeze(["audio", "remote-notification"]);

/** Shared App Group identifier linking the main app and Notification Service Extension. */
export function appGroupId(bundleId) {
  if (typeof bundleId !== "string" || !bundleId.trim() || /\s/.test(bundleId)) {
    throw new Error(`invalid bundle identifier: ${bundleId}`);
  }
  return `group.${bundleId.trim()}`;
}

/** App entitlements plist giving the main app and NSE shared App Group store access. */
export function appEntitlementsPlist(bundleId) {
  const groupId = appGroupId(bundleId);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>com.apple.security.application-groups</key>
\t<array>
\t\t<string>${groupId}</string>
\t</array>
</dict>
</plist>
`;
}
