import assert from "node:assert/strict";
import { test } from "node:test";

import { readFileSync } from "node:fs";

import {
  appBundleId,
  appEntitlementsPlist,
  appGroupId,
  configureAppTarget,
  hasUiTestTarget,
  infoPlistBrand,
  IOS_BACKGROUND_MODES,
  IOS_ENCRYPTION_COMPLIANCE,
  UI_TEST_TARGET_ID,
} from "./ios-project.mjs";

const SETTINGS = [
  ['"CODE_SIGN_ENTITLEMENTS[sdk=macosx*]"', "App/App-MacCatalyst.entitlements"],
  ['"DEAD_CODE_STRIPPING[sdk=macosx*]"', "YES"],
  ["MIKE_DEVICE_NAME", "iPhone"],
  ['"MIKE_DEVICE_NAME[sdk=macosx*]"', "Mac"],
  ["SUPPORTS_MACCATALYST", "YES"],
];

const configuration = (name, lines) =>
  `\t\t${name} = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n${lines.map((line) => `\t\t\t\t${line}\n`).join("")}\t\t\t};\n\t\t\tname = ${name};\n\t\t};\n`;

// As `cap add ios` writes it: the project's own configurations have no
// bundle identifier, the App target's have one.
const generated = (id) =>
  [
    configuration("ProjectDebug", ["ALWAYS_SEARCH_USER_PATHS = NO;", "IPHONEOS_DEPLOYMENT_TARGET = 18.0;"]),
    ...["Debug", "Release"].map((name) =>
      configuration(name, [
        "ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;",
        "INFOPLIST_FILE = App/Info.plist;",
        "LD_RUNPATH_SEARCH_PATHS = (",
        '\t"$(inherited)",',
        '\t"@executable_path/Frameworks",',
        ");",
        `PRODUCT_BUNDLE_IDENTIFIER = ${id};`,
        'PRODUCT_NAME = "$(TARGET_NAME)";',
        'TARGETED_DEVICE_FAMILY = "1,2";',
      ]),
    ),
    configuration("UITestDebug", [
      "PRODUCT_BUNDLE_IDENTIFIER = com.firm.mike.AppUITests;",
      'TARGETED_DEVICE_FAMILY = "1,2";',
      "TEST_TARGET_NAME = App;",
    ]),
  ].join("");

// As Xcode re-saves a configured project: settings sorted by name, the
// entitlements path quoted, and the person's own bundle identifier.
const resaved = [
  configuration("ProjectDebug", ["ALWAYS_SEARCH_USER_PATHS = NO;"]),
  ...["Debug", "Release"].map((name) =>
    configuration(name, [
      '"CODE_SIGN_ENTITLEMENTS[sdk=macosx*]" = "App/App-MacCatalyst.entitlements";',
      '"DEAD_CODE_STRIPPING[sdk=macosx*]" = YES;',
      "DEVELOPMENT_TEAM = ABCDE12345;",
      "MIKE_DEVICE_NAME = iPhone;",
      '"MIKE_DEVICE_NAME[sdk=macosx*]" = Mac;',
      "PRODUCT_BUNDLE_IDENTIFIER = org.example.desk;",
      "SUPPORTS_MACCATALYST = YES;",
      'TARGETED_DEVICE_FAMILY = "1,2,6";',
    ]),
  ),
  configuration("UITestDebug", ["PRODUCT_BUNDLE_IDENTIFIER = com.firm.mike.AppUITests;", 'TARGETED_DEVICE_FAMILY = "1,2";']),
].join("");

const count = (text, part) => text.split(part).length - 1;

test("a generated project gets every setting in both App configurations and nowhere else", () => {
  const out = configureAppTarget(generated("com.firm.mike"), SETTINGS);
  for (const [name, value] of SETTINGS) assert.equal(count(out, `\t\t\t\t${name} = ${value};\n`), 2, name);
  assert.equal(count(out, 'TARGETED_DEVICE_FAMILY = "1,2,6";'), 2);
  // The UI-test target stays an iPhone and iPad target.
  assert.equal(count(out, 'TARGETED_DEVICE_FAMILY = "1,2";'), 1);
  assert.match(out, /ALWAYS_SEARCH_USER_PATHS = NO;\n\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 18\.0;\n\t\t\t\};/);
});

test("a second run changes nothing", () => {
  const once = configureAppTarget(generated("com.firm.mike"), SETTINGS);
  assert.equal(configureAppTarget(once, SETTINGS), once);
});

test("a project Xcode re-saved, with its own bundle identifier, is already configured", () => {
  assert.equal(appBundleId(resaved), "org.example.desk");
  assert.equal(configureAppTarget(resaved, SETTINGS), resaved);
});

test("a re-saved project still gets a setting added since it was configured", () => {
  const out = configureAppTarget(resaved, [...SETTINGS, ['"EXCLUDED_ARCHS[sdk=macosx*]"', "x86_64"]]);
  assert.equal(count(out, '\t\t\t\t"EXCLUDED_ARCHS[sdk=macosx*]" = x86_64;\n'), 2);
  assert.equal(count(out, "CODE_SIGN_ENTITLEMENTS"), 2);
  assert.equal(count(out, "PRODUCT_BUNDLE_IDENTIFIER = org.example.desk;"), 2);
});

test("a setting with another value is replaced, not given twice", () => {
  const source = resaved.replaceAll("SUPPORTS_MACCATALYST = YES;", "SUPPORTS_MACCATALYST = NO;");
  const out = configureAppTarget(source, SETTINGS);
  assert.equal(count(out, "SUPPORTS_MACCATALYST = YES;"), 2);
  assert.equal(count(out, "SUPPORTS_MACCATALYST"), 2);
});

test("a quoted bundle identifier is read", () => {
  const out = configureAppTarget(generated('"org.example.my-desk"'), SETTINGS);
  assert.equal(appBundleId(out), "org.example.my-desk");
  assert.equal(count(out, "SUPPORTS_MACCATALYST = YES;"), 2);
});

test("a project with no App target configuration is refused", () => {
  const none = configuration("UITestDebug", ["PRODUCT_BUNDLE_IDENTIFIER = com.firm.mike.AppUITests;"]);
  assert.throws(() => configureAppTarget(none, SETTINGS), /could not find the App target/);
});

test("App configurations that disagree on the bundle identifier are refused", () => {
  const mixed = generated("com.firm.mike").replace("PRODUCT_BUNDLE_IDENTIFIER = com.firm.mike;", "PRODUCT_BUNDLE_IDENTIFIER = org.example.desk;");
  assert.throws(() => appBundleId(mixed), /disagree/);
});

test("the UI-test target is found by its marker or, once Xcode has dropped the marker, by its id", () => {
  assert.equal(hasUiTestTarget(generated("com.firm.mike")), false);
  assert.equal(hasUiTestTarget(`// MIKE_UI_TESTS: added\n${resaved}`), true);
  assert.equal(hasUiTestTarget(`${resaved}\t\t${UI_TEST_TARGET_ID} /* AppUITests */ = {\n`), true);
});

test("Info.plist takes the app's name and scheme from the brand, with name-free permission prompts", () => {
  const plist = infoPlistBrand({ name: "Acme Desk", urlScheme: "acme" });
  assert.equal(plist.displayName, "Acme Desk");
  assert.equal(plist.urlScheme, "acme");
  assert.equal(plist.usageDescriptions.NSCameraUsageDescription, "Used when you scan a document.");
  assert.match(plist.usageDescriptions.NSSpeechRecognitionUsageDescription, /\$\(MIKE_DEVICE_NAME\)/);
  for (const text of Object.values(plist.usageDescriptions)) {
    assert.doesNotMatch(text, /\bAcme Desk\b/i);
  }
  assert.throws(() => infoPlistBrand({ name: "Acme", urlScheme: "Bad Scheme" }), /invalid URL scheme/);
  assert.throws(() => infoPlistBrand({ name: " ", urlScheme: "acme" }), /no name/);
});

test("the repository's brand gives a valid Info.plist without any product name in permission prompts", () => {
  const brand = JSON.parse(readFileSync(new URL("../../packages/brand/brand.json", import.meta.url), "utf8"));
  const plist = infoPlistBrand(brand);
  assert.equal(plist.displayName, brand.name);
  for (const text of Object.values(plist.usageDescriptions)) {
    for (const guarded of [brand.name, ...brand.formerNames]) {
      assert.doesNotMatch(text, new RegExp(`\\b${guarded}\\b`, "i"));
    }
  }
});

test("iOS export compliance, background modes, and App Group entitlements", () => {
  assert.equal(IOS_ENCRYPTION_COMPLIANCE.ITSAppUsesNonExemptEncryption, true);
  assert.ok(IOS_BACKGROUND_MODES.includes("audio"));
  assert.ok(IOS_BACKGROUND_MODES.includes("remote-notification"));
  assert.equal(appGroupId("news.choir.scripta"), "group.news.choir.scripta");
  assert.throws(() => appGroupId(" "), /invalid bundle identifier/);
  assert.throws(() => appGroupId("bad bundle id"), /invalid bundle identifier/);

  const entitlements = appEntitlementsPlist("news.choir.scripta");
  assert.match(entitlements, /com\.apple\.security\.application-groups/);
  assert.match(entitlements, /<string>group\.news\.choir\.scripta<\/string>/);
});

test("configure-ios.mjs writes ITSAppUsesNonExemptEncryption, remote-notification, and backup exclusion", () => {
  const source = readFileSync(new URL("./configure-ios.mjs", import.meta.url), "utf8");
  assert.match(source, /IOS_ENCRYPTION_COMPLIANCE/);
  assert.match(source, /IOS_BACKGROUND_MODES/);
  assert.match(source, /isExcludedFromBackup = true/);
  assert.match(source, /appEntitlementsPlist/);
});

test("iOS device, simulator, and Mac Catalyst CODE_SIGN_ENTITLEMENTS settings apply cleanly and idempotently", () => {
  const entitlementSettings = [
    ['"CODE_SIGN_ENTITLEMENTS[sdk=iphoneos*]"', "App/App.entitlements"],
    ['"CODE_SIGN_ENTITLEMENTS[sdk=iphonesimulator*]"', "App/App.entitlements"],
    ['"CODE_SIGN_ENTITLEMENTS[sdk=macosx*]"', "App/App-MacCatalyst.entitlements"],
  ];
  const out = configureAppTarget(generated("news.choir.scripta"), entitlementSettings);
  for (const [name, value] of entitlementSettings) {
    assert.equal(count(out, `\t\t\t\t${name} = ${value};\n`), 2, name);
  }
  assert.equal(configureAppTarget(out, entitlementSettings), out);

  // Re-saved Xcode form with quoted values is also recognized as already configured.
  const quoted = out.replaceAll("= App/App.entitlements;", '= "App/App.entitlements";').replaceAll("= App/App-MacCatalyst.entitlements;", '= "App/App-MacCatalyst.entitlements";');
  assert.equal(configureAppTarget(quoted, entitlementSettings), quoted);

  const source = readFileSync(new URL("./configure-ios.mjs", import.meta.url), "utf8");
  assert.match(source, /"CODE_SIGN_ENTITLEMENTS\[sdk=iphoneos\*\]".*App\/App\.entitlements/);
  assert.match(source, /"CODE_SIGN_ENTITLEMENTS\[sdk=iphonesimulator\*\]".*App\/App\.entitlements/);
  assert.match(source, /"CODE_SIGN_ENTITLEMENTS\[sdk=macosx\*\]".*catalystEntitlements/);
});
