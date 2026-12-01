/**
 * Prepare player portraits for the site.
 *
 *   npm run players:photos          # optimise everything new
 *   npm run players:photos -- --force   # redo them all
 *
 * Drop a photo into src/assets/players/<TEAM>/ named however is convenient —
 * "Janaka.png", "janaka-don.jpg", "Janaka Don.png" all work. This matches it to
 * a player in config/players.json and writes an optimised copy to
 * src/assets/players/portraits/<roster-id>.webp, which is the only folder the
 * site reads.
 *
 * Why a step at all, rather than pointing the site at the originals:
 *
 *   - The originals are 2.5MB PNG cut-outs. Astro resizes them for the browser,
 *     so visitors never download that — but every one of them is committed, and
 *     a repository that gains 2.5MB per player gets unpleasant quickly.
 *   - The site keys portraits on roster id. Matching on a filename would mean
 *     two players called Dinuth silently sharing a photo.
 *
 * Alpha is preserved: these are cut-outs, and the card draws them over the club
 * navy.
 */

import { readdir, mkdir, stat, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname, extname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SOURCE = resolve(ROOT, 'src/assets/players');
const OUT = resolve(SOURCE, 'portraits');

/* The card is 4:5 and at most ~320 CSS px wide, so Astro's largest variant is
   640px. 800 leaves headroom for a bigger card later without carrying a file
   nothing can use. */
const WIDTH = 800;
const HEIGHT = 1200;
const QUALITY = 82;

const force = process.argv.includes('--force');

const roster = JSON.parse(await readFile(resolve(ROOT, 'config/players.json'), 'utf8')).players;
const season = JSON.parse(await readFile(resolve(ROOT, 'config/season-2026-27.json'), 'utf8'));

/*
  Sides that wear their own kit keep their own folder of portraits, because
  src/lib/portraits.ts will not fall back to the club photo for them — a
  player who turns out for both LOC 2 and Grade 4 would otherwise appear on
  the Sunday squad page in the Saturday kit.

  The source folder is matched to the side by name, so dropping a photo in
  src/assets/players/Grade4/ is all it takes: "Grade4" and "grade-4" normalise
  to the same thing. LOC1 and LOC2 normalise onto their slugs too, but neither
  is marked ownKit, so neither gets a folder — they share the club photo, which
  is the arrangement they already had.
*/
const ownKit = new Map(
  (season.teams ?? [])
    .filter((t) => t.ownKit)
    .map((t) => [String(t.slug).replace(/[^a-z0-9]/gi, '').toLowerCase(), t.slug]),
);

const ownKitSlugs = new Set(ownKit.values());

/**
 * Whether a kit photo of this player may also serve as their club photo.
 *
 * Only when the own-kit side is the only side they turn out for. Aruna Perera
 * plays LOC 2 as well as Grade 4, so his Sunday photo standing in as the club
 * photo would put him in the blue kit on the LOC 2 squad page — the very thing
 * the own-kit rule exists to prevent, arriving by the back door. He keeps the
 * silhouette off the Sunday page until the club photographs him in whites.
 *
 * Someone who only plays Grade 4 has no such conflict: the kit photo is the
 * only photo of them there will ever be, and a silhouette on /stats/ and the
 * all-time table when a real photograph exists helps nobody.
 */
const kitPhotoCanStandIn = (player) =>
  (player.teams ?? []).every((t) => ownKitSlugs.has(t));

/**
 * Everything a photo for this player might plausibly be called.
 *
 * Surname is included because people name files both ways — "Demika.png" is as
 * likely as "Tharindu.png". Where a surname is shared (two Deerasooriyas, two
 * Dons) the match comes back ambiguous and the file is reported rather than
 * guessed at, which is the behaviour that matters.
 */
const keysFor = (p) => {
  const [first, ...rest] = p.name.split(/\s+/);
  const last = rest[rest.length - 1] ?? '';
  return new Set(
    [p.id, p.name, first, last, `${first} ${last}`, ...(p.aliases ?? [])]
      .filter(Boolean)
      .map((k) => k.toLowerCase().replace(/[^a-z0-9]/g, '')),
  );
};

const index = roster.filter((p) => p.active).map((p) => ({ player: p, keys: keysFor(p) }));

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

function match(filename) {
  const key = norm(basename(filename, extname(filename)));
  const hits = index.filter((e) => e.keys.has(key));
  if (hits.length === 1) return { player: hits[0].player };
  if (hits.length > 1) return { ambiguous: hits.map((h) => h.player.name) };
  return {};
}

/**
 * A cut-out, framed to fill the card.
 *
 * Two things vary between the photos the club sends, and both used to show:
 *
 *   - How much empty space surrounds the subject. The LOC 1 cut-outs fill
 *     80-98% of their frame; the LOC 2 ones only 69-80%. Resizing the frame
 *     rather than the person meant the emptier photos rendered a smaller
 *     player, for no reason a reader could see.
 *   - The frame's shape. Six arrive 1024x1536, which is already 2:3, but
 *     Malith Kanahara's is 1166x1349. Fitted whole into 2:3 he was limited by
 *     his width and came out 275px short of the frame — visibly shorter than
 *     the team-mates beside him.
 *
 * So the subject is measured first and then sized to the card, rather than the
 * file being sized to the card. Height always fills: everyone stands the same
 * height on their card whatever the source. Width is centred, padded when the
 * subject is narrower than 2:3 — which is most people — and cropped when wider,
 * because a person cannot be made narrower and an arm's width costs less than
 * the height does.
 */
/**
 * A subject this much taller than the card is a full-length shot, not a
 * head-and-shoulders one.
 *
 * The card is 2:3, so 0.67. Measured across the squad, head-and-torso cut-outs
 * land between 0.46 and 0.68; Malith Kanahara's full-length photo is 0.32. Fit
 * that whole into the card and he is a small figure stranded in the middle of
 * an empty frame — the card has one player on it and should show him, not the
 * room he is standing in.
 */
const FULL_LENGTH = 0.45;

/*
 * How much of the card's width a subject may overflow before it is sized to
 * the width rather than cropped. 5% is 40px — twice the widest incidental
 * crop in the current squad (13px a side) and well under Malith Kanahara's
 * 46px a side, which is the one that was taking arms off.
 */
const MAX_SIDE_CROP = 0.05;

async function toPortrait(src) {
  const trimmed = await sharp(src).trim({ threshold: 1 }).toBuffer().catch(() => null);
  const source = trimmed ?? (await sharp(src).toBuffer());
  const { width: sw, height: sh } = await sharp(source).metadata();

  // A full-length photo is filled to the card's width and cut off at the
  // bottom, keeping the head and as much of the body as the card has room for.
  if (sw / sh < FULL_LENGTH) {
    const scaled = await sharp(source).resize({ width: WIDTH }).toBuffer();
    const { height } = await sharp(scaled).metadata();
    return sharp(scaled)
      .extract({ left: 0, top: 0, width: WIDTH, height: Math.min(HEIGHT, height) })
      .webp({ quality: QUALITY, alphaQuality: 90 })
      .toBuffer();
  }

  // Everything else fills the card's height, so every player stands the same
  // height whatever shape their photo arrived in.
  const tall = await sharp(source).resize({ height: HEIGHT, fit: 'inside', withoutEnlargement: false }).toBuffer();
  const { width } = await sharp(tall).metadata();

  /*
    A subject so much wider than the card that filling the height would cut
    into them is sized to the card's width instead, and hung from the top.

    Filling the height used to crop the sides whatever the overflow, on the
    reasoning that an arm's width costs less than the height does. Malith
    Kanahara's photo is the case that disproves it: his cut-out trims to 0.74
    where the rest of the squad lands between 0.51 and 0.59, because his was
    taken closer. Filling the height took 92px off his width — both arms ran
    off the edges and SOUTH EASTERN DREAMERS was cut mid-word, which reads as
    a broken card rather than a tight one.

    Sizing to width costs him about a tenth of his height against his
    team-mates. That shows far less than severed arms, and the padding below
    him is transparent over the club navy, so there is nothing to see: the
    card is 4:5 and crops from the top, so most of it is never on screen.

    The tolerance matters as much as the rule. Three of the squad trim to
    between 0.667 and 0.689 — a hair over 2:3 — and filling the height takes
    7 to 13px off each side of them, which is empty frame, not shoulder.
    Sending those down the width path would rewrite three good cards to make
    everyone on them 3% shorter, so the overflow has to be worth acting on
    before it is acted on.
  */
  if (width - WIDTH > WIDTH * MAX_SIDE_CROP) {
    const wide = await sharp(source).resize({ width: WIDTH }).toBuffer();
    const { height } = await sharp(wide).metadata();
    // extend and extract cannot share one pipeline — extract measures the
    // input, not the extended result — so the padding is written out first.
    const padded =
      height >= HEIGHT
        ? wide
        : await sharp(wide)
            .extend({ bottom: HEIGHT - height, background: { r: 0, g: 0, b: 0, alpha: 0 } })
            .toBuffer();
    return sharp(padded)
      .extract({ left: 0, top: 0, width: WIDTH, height: HEIGHT })
      .webp({ quality: QUALITY, alphaQuality: 90 })
      .toBuffer();
  }

  // Within the tolerance: fill the height, and centre what little spills.
  const framed =
    width > WIDTH
      ? sharp(tall).extract({
          left: Math.round((width - WIDTH) / 2),
          top: 0,
          width: WIDTH,
          height: HEIGHT,
        })
      : sharp(tall).extend({
          left: Math.floor((WIDTH - width) / 2),
          right: Math.ceil((WIDTH - width) / 2),
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        });

  return framed.webp({ quality: QUALITY, alphaQuality: 90 }).toBuffer();
}

/*
  Kit folders go last. A kit photo stands in as the club photo only when no
  other one exists, so the sides that supply the club photo have to be read
  first — otherwise Grade4, which sorts before LOC2, claims Harith Perera's
  club photo for the Sunday kit and LOC2's Saturday one is then skipped as
  "already up to date".
*/
const isKit = (name) => ownKit.has(name.replace(/[^a-z0-9]/gi, '').toLowerCase());
const teams = (await readdir(SOURCE, { withFileTypes: true }))
  .filter((d) => d.isDirectory() && d.name !== 'portraits')
  .map((d) => d.name)
  .sort((a, b) => Number(isKit(a)) - Number(isKit(b)) || a.localeCompare(b));

await mkdir(OUT, { recursive: true });

const done = [];
const skipped = [];
const unmatched = [];
const alsoDefault = [];
let savedBytes = 0;

for (const team of teams) {
  const dir = resolve(SOURCE, team);
  const kit = ownKit.get(team.replace(/[^a-z0-9]/gi, '').toLowerCase());
  for (const file of (await readdir(dir)).sort()) {
    if (!/\.(png|jpe?g|webp|avif|tiff?)$/i.test(file)) continue;

    const { player, ambiguous } = match(file);

    if (ambiguous) {
      unmatched.push(`${team}/${file} — matches ${ambiguous.join(' and ')}; rename it to the roster id`);
      continue;
    }
    if (!player) {
      unmatched.push(`${team}/${file} — no player in config/players.json answers to this name`);
      continue;
    }

    const src = resolve(dir, file);
    const dest = kit ? resolve(OUT, kit, `${player.id}.webp`) : resolve(OUT, `${player.id}.webp`);

    if (!force && existsSync(dest) && (await stat(dest)).mtimeMs >= (await stat(src)).mtimeMs) {
      skipped.push(player.name);
      continue;
    }

    const before = (await stat(src)).size;
    const buf = await toPortrait(src);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, buf);

    /*
      A kit photo stands in as the club photo only for a player who turns out
      for no other side — see kitPhotoCanStandIn. A club photo that already
      exists is left alone either way: it is the Saturday kit, and this is not
      it.
    */
    if (kit && kitPhotoCanStandIn(player)) {
      const fallback = resolve(OUT, `${player.id}.webp`);
      if (!existsSync(fallback)) {
        await writeFile(fallback, buf);
        alsoDefault.push(player.name);
      }
    }

    savedBytes += before - buf.length;
    done.push({
      name: player.name,
      id: player.id,
      kit,
      from: `${team}/${file}`,
      before,
      after: buf.length,
    });
  }
}

const mb = (n) => `${(n / 1048576).toFixed(2)} MB`;

if (done.length) {
  console.log(`\n  optimised ${done.length} portrait(s):\n`);
  for (const d of done) {
    console.log(
      `    ${d.name.padEnd(24)} ${mb(d.before).padStart(8)} -> ${mb(d.after).padStart(8)}` +
        `   ${d.kit ? `${d.kit}/` : ''}${d.id}.webp`,
    );
  }
  console.log(`\n  saved ${mb(savedBytes)}`);
}
if (alsoDefault.length) {
  console.log(`\n  also used as the club photo (no other one exists): ${alsoDefault.join(', ')}`);
}
if (skipped.length) console.log(`\n  unchanged: ${skipped.join(', ')}`);
if (unmatched.length) {
  console.log(`\n  ${unmatched.length} file(s) not used:`);
  for (const u of unmatched) console.log(`    · ${u}`);
}

const withPhoto = new Set(done.map((d) => d.id));
const missing = index
  .filter((e) => !existsSync(resolve(OUT, `${e.player.id}.webp`)) && !withPhoto.has(e.player.id))
  .map((e) => e.player.name);
if (missing.length) {
  console.log(`\n  ${missing.length} player(s) still without a photo:`);
  console.log(`    ${missing.join(', ')}`);
}
console.log();
