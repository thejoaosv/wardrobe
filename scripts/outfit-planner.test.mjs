import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { IMAGE_INPUT_LIMIT, buildTryOnPrompt, garmentSheet, hasTransparentBackground, tryOnReferences } from "./import-job-api.mjs";
import { pickModels } from "./openai-provider.mjs";
import { duplicateCombos, historyFor, includeIssues, layerIssues, pairIssues, planIssues, repeatedGarments, repeatedGarmentsForAll, restyleIssues, rotationIssues, swapIssues, validatePlan } from "./outfit-planner.mjs";

const items = [
  { id: "tee", part: "upperbody" },
  { id: "shirt", part: "upperbody" },
  { id: "jeans", part: "lowerbody" },
  { id: "chinos", part: "lowerbody" },
];
const plan = (date, garmentIds) => ({ date, garmentIds });

test("validatePlan drops unknown ids, duplicate parts, and fails skipped dates", () => {
  const days = [{ date: "2026-11-16", style: "casual" }];
  const [day] = validatePlan({ outfits: [{ date: "2026-11-16", name: "A", garmentIds: ["tee", "shirt", "ghost", "jeans"], reason: "" }] }, { items, days });
  assert.deepEqual(day.garmentIds, ["tee", "jeans"]);
  assert.equal(day.style, "casual");
  assert.throws(() => validatePlan({ outfits: [] }, { items, days }), /no usable outfit/);
  // A top alone isn't an outfit, and only one accessory is kept since the app shows one.
  assert.throws(() => validatePlan({ outfits: [{ date: "2026-11-16", garmentIds: ["tee"] }] }, { items, days }), /no usable outfit/);
  const extras = [...items, { id: "cap", part: "accessories_up" }, { id: "watch", part: "accessories_up" }];
  assert.deepEqual(validatePlan({ outfits: [{ date: "2026-11-16", garmentIds: ["tee", "jeans", "cap", "watch"] }] }, { items: extras, days })[0].garmentIds, ["tee", "jeans", "cap"]);
});

test("historyFor excludes target dates and far-away plans", () => {
  const plans = { "2026-11-01": plan("2026-11-01", ["tee"]), "2026-11-16": plan("2026-11-16", ["shirt"]), "2025-01-01": plan("2025-01-01", ["jeans"]) };
  assert.deepEqual(historyFor(plans, ["2026-11-16"]).map((p) => p.date), ["2026-11-01"]);
});

test("repeats and duplicate combos are detected", () => {
  const plans = { "2026-11-16": plan("2026-11-16", ["tee", "jeans"]), "2026-11-18": plan("2026-11-18", ["jeans", "tee"]), "2026-11-30": plan("2026-11-30", ["tee", "chinos"]) };
  assert.deepEqual(repeatedGarments(plans, "2026-11-18").sort(), ["jeans", "tee"]);
  assert.deepEqual(repeatedGarments(plans, "2026-11-30"), []);
  assert.deepEqual(duplicateCombos(plans).sort(), ["2026-11-16", "2026-11-18"]);
});

test("wear limits let jeans repeat on close days but not tees", () => {
  const plans = {
    "2026-11-16": plan("2026-11-16", ["tee", "jeans"]),
    "2026-11-17": plan("2026-11-17", ["shirt", "jeans"]),
    "2026-11-18": plan("2026-11-18", ["tee", "jeans"]),
  };
  // Three wears of three-wear jeans are fine; the tee back after two days is not.
  assert.deepEqual(repeatedGarments(plans, "2026-11-18", items), ["tee"]);
  plans["2026-11-19"] = plan("2026-11-19", ["shirt", "jeans"]);
  assert.ok(repeatedGarments(plans, "2026-11-19", items).includes("jeans"));
  // The user can say these jeans are a one-wear piece.
  assert.deepEqual(repeatedGarments(plans, "2026-11-17", [{ id: "jeans", part: "lowerbody", wears: 1 }]).sort(), ["jeans", "shirt"]);
});

test("swapIssues only accepts swapping the one piece for the same part", () => {
  const days = [{ date: "2026-11-16", replace: "tee", keep: ["jeans"] }];
  assert.deepEqual(swapIssues(days, [plan("2026-11-16", ["shirt", "jeans"])], items), []);
  assert.equal(swapIssues(days, [plan("2026-11-16", ["shirt", "chinos"])], items).length, 1);
  assert.equal(swapIssues(days, [plan("2026-11-16", ["tee", "jeans"])], items).length, 1);
  assert.deepEqual(swapIssues([{ date: "2026-11-16", style: "casual" }], [plan("2026-11-16", ["tee", "chinos"])], items), []);
});

test("planIssues only flags avoidable repeats", () => {
  const plans = { "2026-11-16": plan("2026-11-16", ["tee", "jeans"]) };
  const issues = planIssues(plans, [plan("2026-11-17", ["tee", "chinos"])], items);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /wears tee past/);
  // With a single top, reusing it is unavoidable.
  assert.deepEqual(planIssues(plans, [plan("2026-11-17", ["tee", "chinos"])], items.filter((item) => item.id !== "shirt")), []);
  // A one-top, one-bottom wardrobe can only repeat itself.
  const tiny = items.filter((item) => ["tee", "jeans"].includes(item.id));
  assert.deepEqual(planIssues(plans, [plan("2026-11-18", ["tee", "jeans"])], tiny), []);
  assert.match(planIssues(plans, [plan("2026-11-30", ["jeans", "tee"])], items).join(), /repeats an earlier outfit/);
});

test("pickModels takes the newest version of each task tier, not the biggest model", () => {
  const ids = ["gpt-6.1-sol", "gpt-6-astra", "gpt-6.1-terra", "gpt-5.6-terra", "gpt-6-luna", "gpt-5.6-luna", "gpt-image-2", "gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-6.1-terra-2026-10-01"];
  assert.deepEqual(pickModels(ids), { image: "gpt-image-2.6-sunburst", vision: "gpt-6.1-terra", planner: "gpt-6.1-terra", imageAgent: "gpt-6-luna" });
  // Accounts without tiered models fall back to the newest mini.
  assert.equal(pickModels(["gpt-5.4", "gpt-5.4-mini", "gpt-5-mini"]).planner, "gpt-5.4-mini");
});

test("hasTransparentBackground tells real alpha from a chroma backdrop", async () => {
  const garment = await sharp({ create: { width: 40, height: 40, channels: 4, background: { r: 20, g: 30, b: 90, alpha: 1 } } }).png().toBuffer();
  const cutout = await sharp({ create: { width: 100, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: garment, left: 30, top: 30 }]).png().toBuffer();
  const keyed = await sharp({ create: { width: 100, height: 100, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } } }).composite([{ input: garment, left: 30, top: 30 }]).png().toBuffer();
  assert.equal(await hasTransparentBackground(cutout), true);
  assert.equal(await hasTransparentBackground(keyed), false);
});

test("try-ons edit the user's photo with front cutouts, keeping their pose", () => {
  const plan = { name: "Rugby Street", style: "Streetwear", weather: "rain" };
  const garments = [{ name: "Rugby shirt", part: "upperbody", image: "/a.png", backImage: "/a-back.png", text: 'chest: small "RUGBY"' }, { name: "Jeans", part: "lowerbody", image: "/b.png" }];
  // A back photo no longer turns the pose or adds an image.
  assert.deepEqual(tryOnReferences(garments).map((ref) => `${ref.item.name}:${ref.side}`), ["Rugby shirt:front", "Jeans:front"]);
  const prompt = buildTryOnPrompt(plan, garments);
  assert.match(prompt, /Edit Image 1/);
  assert.match(prompt, /same pose/);
  assert.match(prompt, /Image 2: exact base top \(Rugby shirt\)\. Its text reads: chest: small "RUGBY"/);
  assert.doesNotMatch(prompt, /back view of/);
  // With a face close-up as Image 2, the garments move up one.
  const withFace = buildTryOnPrompt(plan, garments, { face: true });
  assert.match(withFace, /Image 2: a close-up of the same person's head/);
  assert.match(withFace, /Image 3: exact base top \(Rugby shirt\)/);
});

test("layerIssues follows the weather only when the wardrobe allows it", () => {
  const wardrobe = [...items, { id: "hoodie", part: "midlayer" }, { id: "shell", part: "wholebody_up" }];
  const day = (weather) => [{ date: "2026-11-16", weather }];
  const worn = (...garmentIds) => [{ date: "2026-11-16", garmentIds }];
  assert.match(layerIssues(day("cold"), worn("tee", "jeans"), wardrobe)[0], /midlayer/);
  assert.deepEqual(layerIssues(day("cold"), worn("tee", "hoodie", "jeans"), wardrobe), []);
  assert.match(layerIssues(day("warm"), worn("tee", "hoodie", "jeans"), wardrobe)[0], /warm/);
  assert.match(layerIssues(day("rain"), worn("tee", "jeans"), wardrobe)[0], /outer/);
  // Nothing to layer with is not a rule break.
  assert.deepEqual(layerIssues(day("cold"), worn("tee", "jeans"), items), []);
  // A midlayer alone is not a base top.
  assert.throws(() => validatePlan({ outfits: [{ date: "2026-11-16", garmentIds: ["hoodie", "jeans"] }] }, { items: wardrobe, days: day("cold") }), /no usable outfit/);
});

test("includeIssues flags a day that skipped the piece to build around", () => {
  const days = [{ date: "2026-11-16", include: "shirt" }, { date: "2026-11-17" }];
  const planned = [{ date: "2026-11-16", garmentIds: ["tee", "jeans"] }, { date: "2026-11-17", garmentIds: ["tee", "jeans"] }];
  assert.match(includeIssues(days, planned)[0], /2026-11-16 must include shirt/);
  assert.deepEqual(includeIssues(days, [{ date: "2026-11-16", garmentIds: ["shirt", "jeans"] }]), []);
  const [day] = validatePlan({ outfits: [{ date: "2026-11-16", garmentIds: ["shirt", "jeans"] }] }, { items, days: [{ date: "2026-11-16", style: "x", palette: "bold", note: "dinner" }] });
  assert.equal(day.palette, "bold");
  assert.equal(day.note, "dinner");
});

test("the same jeans and hoodie together on close days is flagged, apart is fine", () => {
  const closet = [...items, { id: "hoodie", part: "midlayer" }, { id: "sweater", part: "midlayer" }, { id: "sneakers", part: "shoes" }];
  const plans = { "2026-11-18": plan("2026-11-18", ["tee", "hoodie", "jeans", "sneakers"]) };
  assert.equal(pairIssues(plans, [plan("2026-11-19", ["shirt", "hoodie", "jeans", "sneakers"])], closet).length, 1);
  // Shoes repeat freely, and the same jeans with another hoodie is a new look.
  assert.deepEqual(pairIssues(plans, [plan("2026-11-19", ["shirt", "sweater", "jeans", "sneakers"])], closet), []);
  assert.deepEqual(pairIssues(plans, [plan("2026-11-30", ["shirt", "hoodie", "jeans"])], closet), []);
});

test("rotation allows one extra wear but not leaning on a favorite", () => {
  const closet = [...items, { id: "cords", part: "lowerbody" }];
  const plans = { "2026-11-17": plan("2026-11-17", ["tee", "jeans"]) };
  // Jeans two days running while chinos are unworn: fine.
  assert.deepEqual(rotationIssues(plans, [plan("2026-11-18", ["shirt", "jeans"])], closet), []);
  // A third day of jeans with chinos and cords still unworn: rotate.
  const three = rotationIssues({ ...plans, "2026-11-18": plan("2026-11-18", ["shirt", "jeans"]) }, [plan("2026-11-19", ["tee", "jeans"])], closet);
  assert.equal(three.length, 1);
  assert.match(three[0], /rotate/);
  // A piece the user asked to build around is exempt.
  assert.deepEqual(rotationIssues({ ...plans, "2026-11-18": plan("2026-11-18", ["shirt", "jeans"]) }, [plan("2026-11-19", ["tee", "jeans"])], closet, [{ date: "2026-11-19", include: "jeans" }]), []);
});

test("a restyle must not return to a seen outfit or change just one piece", () => {
  const closet = [...items, { id: "hoodie", part: "midlayer" }];
  const days = [{ date: "2026-11-19", avoid: [["tee", "jeans", "hoodie"], ["shirt", "chinos"]] }];
  assert.match(restyleIssues(days, [plan("2026-11-19", ["chinos", "shirt"])], closet)[0], /already rejected/);
  assert.match(restyleIssues(days, [plan("2026-11-19", ["shirt", "jeans", "hoodie"])], closet)[0], /only 1 piece/);
  // Close to the older outfit counts too, not only the current one.
  assert.match(restyleIssues(days, [plan("2026-11-19", ["shirt", "chinos", "hoodie"])], closet)[0] ?? "", /only 1 piece/);
  assert.deepEqual(restyleIssues([{ date: "2026-11-19", avoid: [["tee", "jeans", "hoodie"]] }], [plan("2026-11-19", ["shirt", "chinos", "hoodie"])], closet), []);
});

test("too many garments for the image tool share one numbered sheet", async () => {
  const plan = { name: "Layers", style: "Casual", weather: "cold" };
  const garments = ["upperbody", "midlayer", "lowerbody", "shoes"].map((part) => ({ name: part, part, image: `/${part}.png` }));
  // Photo, face close-up and four cutouts would be six inputs.
  assert.ok(2 + garments.length > IMAGE_INPUT_LIMIT);
  const prompt = buildTryOnPrompt(plan, garments, { face: true, sheet: true });
  assert.match(prompt, /Image 3: a reference sheet with every garment/);
  assert.match(prompt, /4\. exact shoes \(shoes\)/);
  assert.doesNotMatch(prompt, /Image 4/);
  const square = await sharp({ create: { width: 200, height: 300, channels: 4, background: "#ff000080" } }).png().toBuffer();
  const sheet = await sharp(await garmentSheet([square, square, square, square])).metadata();
  assert.deepEqual([sheet.width, sheet.height], [1536, 1536]);
  assert.deepEqual(await sharp(await garmentSheet(Array(5).fill(square))).metadata().then((m) => [m.width, m.height]), [2304, 1536]);
});

test("pair and restyle rules give way when the wardrobe can't avoid them", () => {
  // Two tops and one bottom make two top-bottom pairs, so a third nearby day has to repeat one.
  const small = [{ id: "tee", part: "upperbody" }, { id: "shirt", part: "upperbody" }, { id: "jeans", part: "lowerbody" }];
  const bigger = [...small, { id: "chinos", part: "lowerbody" }];
  const plans = { "2026-11-17": plan("2026-11-17", ["tee", "jeans"]), "2026-11-18": plan("2026-11-18", ["shirt", "jeans"]) };
  assert.deepEqual(pairIssues(plans, [plan("2026-11-19", ["tee", "jeans"])], small), []);
  // With chinos there are four pairs, so the same repeat is avoidable.
  assert.equal(pairIssues(plans, [plan("2026-11-19", ["tee", "jeans"])], bigger).length, 1);
  // A restyle can change only the top when the other top is the only alternative.
  const days = [{ date: "2026-11-19", avoid: [["tee", "jeans"]] }];
  assert.deepEqual(restyleIssues(days, [plan("2026-11-19", ["shirt", "jeans"])], small), []);
  assert.match(restyleIssues(days, [plan("2026-11-19", ["shirt", "jeans"])], bigger)[0], /only 1 piece/);
});

test("repeatedGarmentsForAll matches repeatedGarments for every date", () => {
  const plans = {
    "2026-11-14": plan("2026-11-14", ["tee", "jeans"]),
    "2026-11-16": plan("2026-11-16", ["shirt", "jeans"]),
    "2026-11-17": plan("2026-11-17", ["tee", "jeans"]),
    "2026-11-18": plan("2026-11-18", ["shirt", "jeans"]),
    "2026-11-25": plan("2026-11-25", ["tee", "chinos"]),
  };
  const all = repeatedGarmentsForAll(plans, items);
  for (const date of Object.keys(plans)) {
    assert.deepEqual(all.get(date), repeatedGarments(plans, date, items));
  }
});
