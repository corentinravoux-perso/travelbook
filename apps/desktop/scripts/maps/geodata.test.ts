import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportSizes, runSteps, type MapIndex } from './build-geodata.ts';
import {
  CACHE_DIR,
  LAKES_URL,
  NATURAL_EARTH_COMMIT,
  OVERTURE_RELEASE,
  WORLD_LAND_URL,
  PERSPECTIVES_VERSION,
  perspectivesCacheFile,
  type CatalogEntry,
} from './overture.ts';
import {
  mkdir,
  mkdtemp,
  readFile as readText,
  readdir as listDir,
  rm,
  truncate,
  writeFile as saveText,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { crc32 } from 'node:zlib';
import { BASE_BUDGET_BYTES, indexFile, mapDirs } from './outputs.ts';
import {
  PERSPECTIVE_OVERRIDES,
  acceptedBy,
  filterWarning,
  keepOwnPerspective,
  perspectiveEntries,
  unmatchedOverrides,
} from './perspectives.ts';
import {
  HERITAGE_BOOST,
  applyOverrides,
  assemble,
  frenchNames,
  geonamesCandidates,
  geonamesCities,
  geonamesRows,
  haversineKm,
  mainWords,
  newCities,
  sightsOf,
  skippedLines,
  unzipLines,
  type BundledPlace,
  type CityCandidate,
  type MapPlacesFile,
  type PlacesOverrides,
} from './places.ts';
import {
  IncompleteSightsError,
  SIGHT_CLASSES,
  TIMEOUT_ATTEMPTS,
  USER_AGENT,
  categoryOf,
  fetchSights,
  parseSights,
  retryAfterMs,
  runSparql,
  sightsQuery,
  type RawSight,
} from './wikidata.ts';
import {
  buildBestPack,
  buildWorld,
  buildPack,
  coverage,
  cutOverlappingRegions,
  dropSmallHoles,
  extentKm,
  featureAreaKm2,
  mainBbox,
  minAreaKm2,
  pickLandLevel,
  pickPackMode,
  polygonsOf,
  quantizationFor,
  ringAreaKm2,
  scaleBbox,
  toleranceMetres,
  type Feature,
  type PackMode,
  type Topology,
} from './simplify.ts';
import {
  SOVEREIGN_OF,
  isosOf,
  placesIso,
  selectSubjects,
  subjectDefs,
  viewersOf,
  type SubjectDef,
} from './subjects.ts';

const MAPS_DIR = join(import.meta.dirname, '../../resources/maps');
const index = JSON.parse(readFileSync(join(MAPS_DIR, 'index.json'), 'utf8')) as MapIndex;
const read = (file: string): Buffer => readFileSync(join(MAPS_DIR, file));

interface Topo {
  arcs: unknown[][];
  objects: Record<
    string,
    { geometries: { type: string; arcs?: unknown[]; properties?: Record<string, string> }[] }
  >;
}
const topo = (id: string): Topo => JSON.parse(read(`subjects/${id}.topo.json`).toString('utf8'));
/** Points of the arcs that the land geometry uses (after simplification). */
function landPoints(id: string): number {
  const t = topo(id);
  const used = new Set<number>();
  const walk = (a: unknown): void => {
    if (Array.isArray(a)) a.forEach(walk);
    else if (typeof a === 'number') used.add(a < 0 ? ~a : a);
  };
  for (const g of t.objects.land!.geometries) walk(g.arcs);
  return [...used].reduce((sum, i) => sum + (t.arcs[i]?.length ?? 0), 0);
}
const entry = (id: string) => {
  const found = index.subjects.find((s) => s.id === id);
  if (!found) throw new Error(`no subject ${id} in index.json`);
  return found;
};

const square = (x: number, y: number, size: number): number[][] => [
  [x, y],
  [x, y + size],
  [x + size, y + size],
  [x + size, y],
  [x, y],
];

describe('the tolerance rule', () => {
  it('is 0.05 mm on a 400 mm page', () => {
    expect(toleranceMetres(1650)).toBeCloseTo(206.25, 2);
    expect(toleranceMetres(280)).toBeCloseTo(35, 5);
  });

  it('drops islets and holes under (0.3 mm on paper)^2', () => {
    // 1650 km on 400 mm: 0.3 mm is 1237.5 m
    expect(minAreaKm2(1650)).toBeCloseTo(1.53, 2);
  });

  it('measures the larger extent of a bbox in km', () => {
    expect(extentKm([0, 0, 1, 2])).toBeCloseTo(221.1, 0);
    expect(extentKm([0, 0, 2, 1])).toBeCloseTo(222.6, 0);
  });

  it('keeps the frame of a country to its main landmass', () => {
    const feature: Feature = {
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'MultiPolygon',
        coordinates: [[square(0, 0, 10)], [square(100, 50, 0.1)]],
      },
    };
    expect(mainBbox(feature)).toEqual([0, 0, 10, 10]);
    scaleBbox([0, 0, 10, 10], 1.3).forEach((v, i) =>
      expect(v).toBeCloseTo([-1.5, -1.5, 11.5, 11.5][i] ?? NaN, 9),
    );
  });

  it('removes only the holes that are too small', () => {
    const feature: Feature = {
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'Polygon',
        coordinates: [square(0, 0, 10), square(1, 1, 0.001), square(4, 4, 2)],
      },
    };
    const geometry = dropSmallHoles(feature, 1).geometry;
    expect(geometry.type === 'Polygon' && geometry.coordinates).toHaveLength(2);
  });
});

describe('the land outline level', () => {
  const box = (x: number, y: number, w: number, h: number): Feature => ({
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [x, y],
          [x, y + h],
          [x + w, y + h],
          [x + w, y],
          [x, y],
        ],
      ],
    },
  });
  const land = box(0, 0, 10, 10);

  it('measures the area the divisions cover, holes removed', () => {
    expect(coverage(land, [box(0, 0, 10, 5), box(0, 5, 10, 5)])).toBeCloseTo(1, 2);
    expect(coverage(land, [box(0, 0, 10, 5)])).toBeCloseTo(0.5, 1);
  });

  it('accepts a level covering at least 98 % and rejects one below', async () => {
    const load = (features: Feature[]) => async () => features;
    const full = [box(0, 0, 10, 9.8)]; // 98 %
    const short = [box(0, 0, 10, 9.7)]; // 97 %
    expect((await pickLandLevel(land, [{ name: 'region', load: load(full) }]))?.name).toBe(
      'region',
    );
    expect(await pickLandLevel(land, [{ name: 'region', load: load(short) }])).toBeNull();
  });

  it('falls through to the next level, and skips empty ones', async () => {
    const half = [box(0, 0, 10, 5)];
    const all = [box(0, 0, 10, 10)];
    const picked = await pickLandLevel(land, [
      { name: 'region', load: async () => [] },
      { name: 'county', load: async () => half },
      { name: 'locality', load: async () => all },
    ]);
    expect(picked?.name).toBe('locality');
  });

  it('draws small islands from the divisions, not from the coarse country polygon', () => {
    // tolerance ~ 9 m on a 70 km extent: Overture's own polygons had 200 and 62 vertices
    expect(landPoints('FR-MQ')).toBeGreaterThanOrEqual(1000);
    expect(landPoints('FR-RE')).toBeGreaterThanOrEqual(1000);
  });

  it('measures a ring across the antimeridian like the same ring elsewhere', () => {
    const ring = (x: number): number[][] => [
      [x - 1, 60],
      [x - 1, 62],
      [x + 1, 62],
      [x + 1, 60],
      [x - 1, 60],
    ];
    const wrapped = ring(180).map(([x, y]) => [x! > 180 ? x! - 360 : x!, y!]);
    expect(ringAreaKm2(wrapped)).toBeCloseTo(ringAreaKm2(ring(0)), 6);
    expect(ringAreaKm2(ring(0))).toBeGreaterThan(20000);
    expect(ringAreaKm2(ring(0))).toBeLessThan(30000);
  });

  it('records where each land outline comes from', () => {
    expect(entry('TH').landSource).toBe('region');
    expect(entry('FR-MQ').landSource).toBe('region');
    // US and Alaska span the antimeridian: their divisions must still be recognised as covering
    expect(entry('US').landSource).toBe('region');
    expect(entry('US-AK').landSource).toBe('county');
  });

  it('keeps Thailand at least as detailed as the country polygon was (3047 points)', () => {
    expect(landPoints('TH')).toBeGreaterThanOrEqual(3047);
  });
});

describe('the subject list', () => {
  const catalog = ['FR', 'MQ', 'RE', 'US', 'TH', 'GI'].map((country) => ({
    id: country,
    country,
    subtype: country === 'GI' ? ('dependency' as const) : ('country' as const),
    nameFr: null,
    namePrimary: country,
    nameEn: null,
    bbox: [0, 0, 1, 1] as [number, number, number, number],
  }));

  it('splits France into the metropole and its overseas departments, and the US into parts', () => {
    const ids = subjectDefs(catalog).map((d) => d.id);
    expect(ids).toEqual(['FR-MET', 'FR-MQ', 'FR-RE', 'GI', 'TH', 'US', 'US-AK', 'US-HI']);
  });

  it('selects by id, ISO code or id prefix and rejects unknown ones', () => {
    const defs = subjectDefs(catalog);
    expect(selectSubjects(defs, ['FR']).map((d) => d.id)).toEqual(['FR-MET', 'FR-MQ', 'FR-RE']);
    expect(selectSubjects(defs, ['us-hi']).map((d) => d.id)).toEqual(['US-HI']);
    expect(() => selectSubjects(defs, ['ZZ'])).toThrow(/unknown/);
  });

  it('throws on an empty selection, which would prune every other subject', () => {
    const defs = subjectDefs(catalog);
    expect(() => selectSubjects(defs, [''])).toThrow(/--only=.* selects no subject/);
    expect(() => selectSubjects(defs, [' ', ''])).toThrow(/selects no subject/);
    expect(() => selectSubjects(defs, [])).toThrow(/selects no subject/);
    expect(() => selectSubjects([], undefined)).toThrow(/holds no subject/);
  });
});

describe('resources/maps/index.json', () => {
  it('records the Overture release it was built from', () => {
    expect(index.overture).toBe(OVERTURE_RELEASE);
    expect(index.built).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('points to an existing file with the recorded sha256, for every subject', () => {
    expect(index.subjects.length).toBeGreaterThan(0);
    for (const subject of index.subjects) {
      expect(existsSync(join(MAPS_DIR, subject.file)), `${subject.id} file`).toBe(true);
      const sha = createHash('sha256').update(read(subject.file)).digest('hex');
      expect(sha, `${subject.id} sha256`).toBe(subject.sha256);
    }
  });

  it('has no file that the index does not list', async () => {
    const entries = await readdir(join(MAPS_DIR, 'subjects'), { withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile())
      .map((e) => relative(MAPS_DIR, join(e.parentPath, e.name)).split(sep).join('/'));
    expect(files.sort()).toEqual(index.subjects.map((s) => s.file).sort());
  });

  it('gives every subject a French name and at least one land polygon', () => {
    for (const subject of index.subjects) {
      expect(subject.name.trim(), `${subject.id} name`).not.toBe('');
      const land = topo(subject.id).objects.land!.geometries;
      expect(land.length, `${subject.id} land`).toBe(1);
      const polygons = land[0]?.type === 'MultiPolygon' ? (land[0].arcs ?? []).length : 1;
      expect(polygons, `${subject.id} polygons`).toBeGreaterThanOrEqual(1);
      expect(Object.keys(topo(subject.id).objects).sort()).toEqual([
        'lakes',
        'land',
        'neighbours',
        'regions',
      ]);
    }
  });

  it('lists Thailand with its 77 provinces, ids from ISO 3166-2', () => {
    const th = entry('TH');
    expect(th.name).toBe('Thaïlande');
    expect(th.kind).toBe('country');
    expect(th.regions).toHaveLength(77);
    expect(th.regions.every((r) => /^TH-\d+$/.test(r.id) && r.name !== '')).toBe(true);
    const drawn = topo('TH').objects.regions!.geometries.map((g) => g.properties?.id);
    expect(drawn.sort()).toEqual(th.regions.map((r) => r.id).sort());
  });

  it('keeps every region of Alaska, the census area inside the Unorganized Borough too', () => {
    const ak = entry('US-AK');
    expect(ak.regions).toHaveLength(21);
    expect(ak.regions.map((r) => r.name)).toEqual(
      expect.arrayContaining(['Unorganized Borough', 'Prince of Wales-Hyder']),
    );
    const drawn = topo('US-AK').objects.regions!.geometries.map((g) => g.properties?.id);
    expect(drawn.sort()).toEqual(ak.regions.map((r) => r.id).sort());
  });

  it('keeps Réunion out of metropolitan France', () => {
    const fr = entry('FR-MET');
    expect(fr.kind).toBe('overseas');
    expect(fr.bbox[0]).toBeGreaterThan(-6);
    expect(fr.bbox[2]).toBeLessThan(10);
    expect(entry('FR-RE').bbox[0]).toBeGreaterThan(50);
  });

  it('draws Lake Titicaca in Peru, clipped to the subject', () => {
    const lakes = topo('PE').objects.lakes!.geometries;
    expect(lakes.some((g) => /titicaca/i.test(g.properties?.name ?? ''))).toBe(true);
  });

  it('keeps the base files small', () => {
    for (const subject of index.subjects) {
      expect(read(subject.file).length, `${subject.id} bytes`).toBeLessThan(2_500_000);
    }
  });
});

describe('the licence of resources/maps', () => {
  it('is declared in LICENCES.json as ODbL, with the Natural Earth lakes noted', () => {
    const own = JSON.parse(readFileSync(join(MAPS_DIR, '../LICENCES.json'), 'utf8')) as {
      entries: { files: string[]; licence: string; author: string; note?: string }[];
    };
    // The presets (`maps/presets/`) are our own work: MIT, checked in presets.test.ts.
    // The world far-context land (`maps/world.topo.json`) is Natural Earth, public domain: its own entry.
    const maps = own.entries.filter((e) =>
      e.files.some(
        (f) =>
          f.startsWith('maps/') && !f.startsWith('maps/presets/') && f !== 'maps/world.topo.json',
      ),
    );
    expect(maps.length).toBeGreaterThan(0);
    for (const e of maps) {
      expect(e.licence).toBe('ODbL 1.0');
      expect(e.author).toBe('© OpenStreetMap contributors, Overture Maps Foundation');
      expect(e.note).toMatch(/Natural Earth/);
    }
    const listed = new Set(maps.flatMap((e) => e.files));
    expect(listed.has('maps/index.json')).toBe(true);
    for (const subject of index.subjects) expect(listed.has(`maps/${subject.file}`)).toBe(true);
  });
});

interface PackTopo {
  arcs: unknown[][];
  objects: Record<
    string,
    { geometries: { arcs?: unknown[]; properties?: Record<string, string> }[] }
  >;
}
/** Arc indices (shared arcs as `~i` folded to `i`) of a geometry. */
function arcIndices(arcs: unknown): number[] {
  if (Array.isArray(arcs)) return arcs.flatMap(arcIndices);
  return typeof arcs === 'number' ? [arcs < 0 ? ~arcs : arcs] : [];
}
/** Points of the arcs of one region of a pack (an arc shared by two regions counts in both). */
function regionPoints(t: PackTopo, id: string): number {
  const region = t.objects.regions?.geometries.find((g) => g.properties?.id === id);
  if (!region) throw new Error(`no region ${id}`);
  return arcIndices(region.arcs).reduce((sum, i) => sum + (t.arcs[i]?.length ?? 0), 0);
}

/** A ring of `n` points around (cx, cy), with a fine relief of `wiggle` x radius. */
function wiggly(cx: number, cy: number, radius: number, n: number, wiggle: number): number[][] {
  const ring = Array.from({ length: n }, (_, k) => {
    const a = (2 * Math.PI * k) / n;
    const r = radius * (1 + wiggle * Math.sin(53 * a) * Math.cos(29 * a));
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  });
  return [...ring, ring[0] ?? []];
}
const region = (id: string, ring: number[][]): Feature => ({
  type: 'Feature',
  properties: { id, name: `Région ${id}` },
  geometry: { type: 'Polygon', coordinates: [ring] },
});

describe('buildPack', () => {
  // The same shape at two scales: a province of 650 km and a county of 11 km.
  const big = region('big', wiggly(10, 10, 3, 2000, 1 / 8000));
  const small = region('small', wiggly(20, 10, 0.05, 2000, 1 / 8000));

  it('writes one object, regions, with the properties of every region', async () => {
    for (const mode of ['per-region', 'finest'] as const) {
      const pack = (await buildPack([big, small], mode)) as unknown as PackTopo;
      expect(Object.keys(pack.objects), mode).toEqual(['regions']);
      expect(pack.objects.regions?.geometries.map((g) => g.properties)).toEqual([
        { id: 'big', name: 'Région big' },
        { id: 'small', name: 'Région small' },
      ]);
    }
  });

  it('simplifies each region at the tolerance of its own extent (per-region)', async () => {
    const pack = (await buildPack([big, small], 'per-region')) as unknown as PackTopo;
    const [a, b] = [regionPoints(pack, 'big'), regionPoints(pack, 'small')];
    // the same shape at the same relative tolerance keeps about the same points
    expect(a / b).toBeGreaterThan(0.5);
    expect(a / b).toBeLessThan(2);
    expect(a).toBeLessThan(400);
  });

  it('simplifies every region at the finest tolerance of the set (finest)', async () => {
    const own = (await buildPack([big, small], 'per-region')) as unknown as PackTopo;
    const finest = (await buildPack([big, small], 'finest')) as unknown as PackTopo;
    expect(regionPoints(finest, 'big')).toBeGreaterThan(2 * regionPoints(own, 'big'));
    expect(regionPoints(finest, 'small')).toBeGreaterThan(0);
  });

  it('keeps the border of two neighbours as one shared arc (finest)', async () => {
    const edge = Array.from({ length: 200 }, (_, k) => [1, k / 200 + 0.001 * Math.sin(k)]);
    const left = region('l', [[0, 0], ...edge, [1, 1], [0, 1], [0, 0]]);
    const right = region('r', [[1, 0], [2, 0], [2, 1], [1, 1], ...[...edge].reverse(), [1, 0]]);
    const pack = (await buildPack([left, right], 'finest')) as unknown as PackTopo;
    const [l, r] = pack.objects.regions?.geometries ?? [];
    const shared = arcIndices(l?.arcs).filter((i) => arcIndices(r?.arcs).includes(i));
    expect(shared.length).toBeGreaterThan(0);
  });

  it('refuses an empty set of regions', async () => {
    await expect(buildPack([])).rejects.toThrow(/at least one region/);
  });
});

describe('quantizationFor', () => {
  it('resolves the tolerance over the larger side of the box', () => {
    expect(quantizationFor([0, 0, 10, 5], 10)).toBe(Math.ceil((10 * 111_320) / 10));
    expect(quantizationFor([0, 0, 5, 10], 10)).toBe(Math.ceil((10 * 111_320) / 10));
  });

  it('never goes under the 100000 of a base file, nor over 1e9', () => {
    expect(quantizationFor([0, 0, 0.01, 0.01], 100)).toBe(100_000);
    expect(quantizationFor([-180, -90, 180, 90], 0.01)).toBe(1e9);
  });
});

describe('the fine region packs', () => {
  const BUNDLED = ['GB', 'GR', 'IT', 'US'];
  const OUT_PACKS = join(import.meta.dirname, 'out/packs');
  const withRegions = index.subjects.filter((s) => s.regions.length > 0);
  /** The file of a pack: bundled in resources, else the build output (absent on a fresh clone). */
  const packFile = (s: (typeof index.subjects)[number]): string | null => {
    if (!s.pack) return null;
    const file = s.pack.bundled
      ? join(MAPS_DIR, s.pack.file)
      : join(OUT_PACKS, `${s.id}.topo.json`);
    return existsSync(file) ? file : null;
  };
  const packOf = (id: string): PackTopo => {
    const file = packFile(entry(id));
    if (!file) throw new Error(`no pack file for ${id}`);
    return JSON.parse(readFileSync(file, 'utf8')) as PackTopo;
  };

  it('gives every subject with regions a pack named after it', () => {
    expect(withRegions.length).toBeGreaterThan(0);
    for (const s of withRegions) {
      expect(s.pack?.file, `${s.id} pack`).toBe(`packs/${s.id}.topo.json`);
      expect(s.pack?.sha256, `${s.id} sha256`).toMatch(/^[0-9a-f]{64}$/);
      expect(s.pack?.bytes, `${s.id} bytes`).toBeGreaterThan(0);
    }
  });

  it('records the mode each pack was built with', () => {
    for (const s of withRegions) {
      expect(['finest', 'per-region'], `${s.id} mode`).toContain(s.pack?.mode);
    }
  });

  it('bundles the packs of the US, GB, IT and GR, and only those', () => {
    const bundled = index.subjects.filter((s) => s.pack?.bundled).map((s) => s.id);
    expect(bundled.sort()).toEqual(BUNDLED);
  });

  it('records the size and sha256 of every pack file that exists', () => {
    let checked = 0;
    for (const s of withRegions) {
      const file = packFile(s);
      if (s.pack?.bundled) expect(file, `${s.id} bundled file`).not.toBeNull();
      if (!file || !s.pack) continue; // not built here: the release holds it
      checked++;
      const bytes = readFileSync(file);
      expect(bytes.length, `${s.id} bytes`).toBe(s.pack.bytes);
      expect(createHash('sha256').update(bytes).digest('hex'), `${s.id} sha256`).toBe(
        s.pack.sha256,
      );
    }
    expect(checked).toBeGreaterThanOrEqual(BUNDLED.length);
  });

  it('has no bundled pack file that the index does not list', async () => {
    const files = await readdir(join(MAPS_DIR, 'packs'));
    const listed = index.subjects.filter((s) => s.pack?.bundled).map((s) => s.pack?.file);
    expect(files.map((f) => `packs/${f}`).sort()).toEqual(listed.sort());
  });

  it('holds the regions of the base file: same ids, same names, one object', () => {
    let checked = 0;
    for (const s of withRegions) {
      if (!packFile(s)) continue;
      checked++;
      const pack = packOf(s.id);
      expect(Object.keys(pack.objects), `${s.id} objects`).toEqual(['regions']);
      const drawn = (pack.objects.regions?.geometries ?? [])
        .map((g) => ({ id: g.properties?.id, name: g.properties?.name }))
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      expect(drawn, `${s.id} regions`).toEqual(s.regions.map((r) => ({ id: r.id, name: r.name })));
      expect(
        drawn.map((r) => r.id),
        `${s.id} order`,
      ).toEqual(s.regions.map((r) => r.id));
    }
    expect(checked).toBeGreaterThanOrEqual(BUNDLED.length);
  });

  it('draws Sicily with more vertices than the IT base file does', () => {
    const base = topo('IT') as unknown as PackTopo;
    expect(regionPoints(packOf('IT'), 'IT-82')).toBeGreaterThan(regionPoints(base, 'IT-82'));
  });

  it('draws the regions of a country with more points than the base file does', () => {
    let checked = 0;
    for (const id of ['IT', 'TH', 'US']) {
      if (!packFile(entry(id))) continue;
      checked++;
      const pack = packOf(id);
      const base = topo(id) as unknown as PackTopo;
      const [fine, coarse] = [pack, base].map((t) =>
        (t.objects.regions?.geometries ?? []).reduce(
          (sum, g) => sum + arcIndices(g.arcs).reduce((n, i) => n + (t.arcs[i]?.length ?? 0), 0),
          0,
        ),
      );
      expect(fine, `${id} points`).toBeGreaterThan(coarse ?? Infinity);
    }
    expect(checked).toBeGreaterThanOrEqual(2);
  });

  it('has bundled packs (their size is reported by the build, never gated: the limit is lifted)', () => {
    const total = index.subjects.reduce((sum, s) => sum + (s.pack?.bundled ? s.pack.bytes : 0), 0);
    expect(total).toBeGreaterThan(0);
  });

  it('lists the bundled packs, and only them, in LICENCES.json', () => {
    const own = JSON.parse(readFileSync(join(MAPS_DIR, '../LICENCES.json'), 'utf8')) as {
      entries: { files: string[] }[];
    };
    const listed = new Set(own.entries.flatMap((e) => e.files));
    expect(listed.has('maps/packs/IT.topo.json')).toBe(true);
    for (const s of withRegions) {
      expect(listed.has(`maps/${s.pack?.file}`), `${s.id} licence`).toBe(s.pack?.bundled === true);
    }
  });
});

const placesFile = (iso: string): MapPlacesFile =>
  JSON.parse(read(`places/${iso}.json`).toString('utf8')) as MapPlacesFile;
const subjectIsos = [...new Set(index.subjects.map((s) => s.id.split('-')[0]!))];
const inBox = (p: BundledPlace, [x0, y0, x1, y1]: [number, number, number, number]): boolean =>
  p.lon >= x0 && p.lon <= x1 && p.lat >= y0 && p.lat <= y1;

describe('the Natural Earth pin', () => {
  it('uses a commit for the lakes and the places, never a branch', () => {
    expect(NATURAL_EARTH_COMMIT).toMatch(/^[0-9a-f]{40}$/);
    expect(LAKES_URL).toContain(`/${NATURAL_EARTH_COMMIT}/`);
    expect(LAKES_URL).not.toContain('/master/');
  });
});

describe('the places helpers', () => {
  it('files the overseas departments of France under FR', () => {
    expect(['MQ', 'GP', 'GF', 'RE', 'YT', 'FR', 'TH', 'US'].map(placesIso)).toEqual([
      'FR',
      'FR',
      'FR',
      'FR',
      'FR',
      'FR',
      'TH',
      'US',
    ]);
  });

  it('measures a distance on the sphere', () => {
    expect(haversineKm(0, 0, 0, 1)).toBeCloseTo(111.19, 1);
    expect(haversineKm(100.5, 13.7, 100.5, 13.7)).toBe(0);
  });

  it('files a Wikidata sight in the category its types and name give', () => {
    const sight = (types: string[], name = 'x', worldHeritage = false) => ({
      types,
      name,
      worldHeritage,
    });
    expect(categoryOf(sight(['Q46169']))).toBe('nature');
    expect(categoryOf(sight([], 'parc national de Manu', true))).toBe('nature');
    expect(categoryOf(sight(['Q23442'], 'Délos', true))).toBe('patrimoine');
    expect(categoryOf(sight(['Q23442']))).toBe('nature');
    expect(categoryOf(sight(['Q40080']))).toBe('plage');
    expect(categoryOf(sight(['Q8072']))).toBe('montagne');
    expect(categoryOf(sight(['Q16970'], 'église'))).toBe('religieux');
    expect(categoryOf(sight(['Q16970'], 'église', true))).toBe('patrimoine');
    expect(categoryOf(sight(['Q839954']))).toBe('patrimoine');
    expect(categoryOf(sight(['Q515']))).toBe('ville');
    expect(categoryOf(sight([]))).toBe('autre');
  });
});

describe('the Wikidata client', () => {
  it('asks for one country, World Heritage first, with French labels', () => {
    const [heritage, temple] = SIGHT_CLASSES;
    const query = sightsQuery('TH', heritage!);
    expect(query).toContain('wdt:P297 "TH"');
    expect(query).toContain('wdt:P1435 wd:Q9259');
    expect(query).toContain('wikibase:sitelinks');
    expect(query).toContain('"fr,en"');
    expect(sightsQuery('TH', temple!, 'Q5393308')).toContain('wdt:P31 wd:Q5393308');
    expect(sightsQuery('TH', temple!)).not.toContain('VALUES');
    expect(() => sightsQuery('TH', temple!, 'Q1')).toThrow();
    expect(() => sightsQuery('TH" } ', heritage!)).toThrow();
  });

  it('has one small query per class: heritage, temple, palace, island, mountain, lake...', () => {
    const ids = SIGHT_CLASSES.map((c) => c.id);
    for (const id of [
      'heritage',
      'temple',
      'palace',
      'castle',
      'church',
      'island',
      'mountain',
      'lake',
      'natural',
      'beach',
      'park',
      'archaeological',
      'museum',
    ]) {
      expect(ids).toContain(id);
    }
    expect(new Set(ids).size).toBe(ids.length);
    const byId = (id: string) => SIGHT_CLASSES.find((c) => c.id === id)!;
    expect(byId('church').minLinks).toBeGreaterThan(byId('temple').minLinks);
  });

  it('sends the generic User-Agent, never a personal address', async () => {
    expect(USER_AGENT).toBe(
      'travelbook-build/0.1 (https://github.com/corentinravoux-perso/travelbook)',
    );
    expect(USER_AGENT).not.toMatch(/@/);
    let seen: Headers | undefined;
    const fake = (async (_url: string, init?: RequestInit) => {
      seen = new Headers(init?.headers);
      return new Response('{"results":{"bindings":[]}}', { status: 200 });
    }) as unknown as typeof fetch;
    await runSparql('SELECT 1', fake, async () => {});
    expect(seen?.get('user-agent')).toBe(USER_AGENT);
  });

  it('waits for Retry-After on HTTP 429, then retries', async () => {
    const waits: number[] = [];
    let calls = 0;
    const fake = (async () => {
      calls += 1;
      return calls === 1
        ? new Response('', { status: 429, headers: { 'Retry-After': '7' } })
        : new Response('{"results":{"bindings":[]}}', { status: 200 });
    }) as unknown as typeof fetch;
    const body = await runSparql('SELECT 1', fake, async (ms) => void waits.push(ms));
    expect(body).toBe('{"results":{"bindings":[]}}');
    expect(waits).toEqual([7000]);
  });

  it('gives up on a client error, and reads Retry-After as seconds or a date', async () => {
    const fake = (async () => new Response('', { status: 400 })) as unknown as typeof fetch;
    await expect(runSparql('SELECT 1', fake, async () => {})).rejects.toThrow('HTTP 400');
    expect(retryAfterMs('12')).toBe(12_000);
    expect(
      retryAfterMs('Wed, 21 Oct 2026 07:28:10 GMT', Date.parse('Wed, 21 Oct 2026 07:28:00 GMT')),
    ).toBe(10_000);
    expect(retryAfterMs(null)).toBe(30_000);
  });

  it('counts an instance of "World Heritage Site" as World Heritage (Machu Picchu)', () => {
    const raw = JSON.stringify({
      results: {
        bindings: [
          {
            item: { value: 'http://www.wikidata.org/entity/Q676203' },
            itemLabel: { value: 'Machu Picchu' },
            coord: { value: 'Point(-72.5456 -13.1633)' },
            links: { value: '151' },
            types: { value: 'Q9259,Q839954' },
          },
        ],
      },
    });
    expect(parseSights(raw)[0]?.worldHeritage).toBe(true);
  });

  it('asks a query that timed out again, with a growing wait, then gives up', async () => {
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => void waits.push(ms);
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      return calls < 3
        ? new Response('', { status: 504 })
        : new Response('{"results":{"bindings":[]}}');
    }) as unknown as typeof fetch;
    expect(await runSparql('SELECT 1', flaky, sleep)).toBe('{"results":{"bindings":[]}}');
    expect(calls).toBe(3);
    expect(waits).toEqual([20_000, 40_000]);

    waits.length = 0;
    calls = 0;
    const down = (async () => {
      calls += 1;
      return new Response('java.util.concurrent.TimeoutException', { status: 500 });
    }) as unknown as typeof fetch;
    await expect(runSparql('SELECT 1', down, sleep)).rejects.toMatchObject({ status: 500 });
    expect(calls).toBe(TIMEOUT_ATTEMPTS);
    expect(waits).toHaveLength(TIMEOUT_ATTEMPTS - 1);
  });

  it('retries a dropped connection, and gives up on a persistent one', async () => {
    const waits: number[] = [];
    let calls = 0;
    const fake = (async () => {
      calls += 1;
      if (calls < 3) throw new TypeError('fetch failed');
      return new Response('{"results":{"bindings":[]}}');
    }) as unknown as typeof fetch;
    await runSparql('SELECT 1', fake, async (ms) => void waits.push(ms));
    expect(waits).toEqual([5_000, 10_000]);
    const dead = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(runSparql('SELECT 1', dead, async () => {})).rejects.toThrow('fetch failed');
  });

  it('caches each class under its own file; a class that keeps timing out fails the country', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wikidata-'));
    let calls = 0;
    let islandDown = true;
    const fake = (async (url: string) => {
      calls += 1;
      const query = decodeURIComponent(new URL(url).searchParams.get('query') ?? '');
      return islandDown && query.includes('wd:Q23442')
        ? new Response('', { status: 504 })
        : new Response('{"results":{"bindings":[]}}');
    }) as unknown as typeof fetch;
    const total = SIGHT_CLASSES.reduce((n, c) => n + Math.max(1, c.seeds.length), 0);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = await fetchSights('XX', fake, async () => {}, dir).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(IncompleteSightsError);
    warn.mockRestore();
    expect(failure).toMatchObject({ iso: 'XX', classes: ['island-Q23442'] });
    expect(calls).toBe(total - 1 + TIMEOUT_ATTEMPTS);
    const files = (await listDir(dir)).sort();
    expect(files).toContain('XX-heritage.json');
    expect(files).toContain('XX-lake-Q23397.json');
    expect(files).toContain('XX-temple-Q5393308.json');
    expect(files).not.toContain('XX-island-Q23442.json');
    expect(files).toHaveLength(total - 1);
    // The next run asks again only for the class that failed, and now has them all.
    calls = 0;
    islandDown = false;
    const raws = await fetchSights('XX', fake, async () => {}, dir);
    expect(calls).toBe(1);
    expect(raws).toHaveLength(total);
    const lake = await readText(join(dir, 'XX-lake-Q23397.json'), 'utf8');
    expect(lake).toContain('bindings');
  });

  const BROKEN =
    '{"head":{"vars":["item"]},"results":{"bindings":[]}}SPARQL-QUERY: queryStr=SELECT ?item\njava.util.concurrent.TimeoutException';

  it('retries a 200 body that is JSON plus a timeout trace, and never caches it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wikidata-'));
    let calls = 0;
    const fake = (async (url: string) => {
      const query = decodeURIComponent(new URL(url).searchParams.get('query') ?? '');
      if (!query.includes('wd:Q23442')) return new Response('{"results":{"bindings":[]}}');
      calls += 1;
      return new Response(calls < 2 ? BROKEN : '{"results":{"bindings":[]}}');
    }) as unknown as typeof fetch;
    await fetchSights('XX', fake, async () => {}, dir);
    expect(calls).toBe(2);
    expect(await readText(join(dir, 'XX-island-Q23442.json'), 'utf8')).toBe(
      '{"results":{"bindings":[]}}',
    );
  });

  it('reports a class whose body stays broken as incomplete, without caching it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wikidata-'));
    let calls = 0;
    const fake = (async (url: string) => {
      const query = decodeURIComponent(new URL(url).searchParams.get('query') ?? '');
      if (!query.includes('wd:Q23442')) return new Response('{"results":{"bindings":[]}}');
      calls += 1;
      return new Response(calls % 2 ? BROKEN : '<html>Bad gateway</html>');
    }) as unknown as typeof fetch;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = await fetchSights('XX', fake, async () => {}, dir).catch((e: unknown) => e);
    warn.mockRestore();
    expect(failure).toBeInstanceOf(IncompleteSightsError);
    expect(failure).toMatchObject({ iso: 'XX', classes: ['island-Q23442'] });
    expect(calls).toBe(TIMEOUT_ATTEMPTS);
    expect(await listDir(dir)).not.toContain('XX-island-Q23442.json');
  });

  it('refetches a corrupt cache file, with a warning that names it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wikidata-'));
    await saveText(join(dir, 'XX-heritage.json'), BROKEN);
    // every other class is fetched too; the point is that heritage is, and is rewritten
    const total = SIGHT_CLASSES.reduce((n, c) => n + Math.max(1, c.seeds.length), 0);
    let calls = 0;
    const fake = (async () => {
      calls += 1;
      return new Response('{"results":{"bindings":[]}}');
    }) as unknown as typeof fetch;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const raws = await fetchSights('XX', fake, async () => {}, dir);
    const messages = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(messages.some((m) => m.includes('XX-heritage.json'))).toBe(true);
    expect(calls).toBe(total);
    expect(raws.every((r) => r === '{"results":{"bindings":[]}}')).toBe(true);
    expect(await readText(join(dir, 'XX-heritage.json'), 'utf8')).toBe(
      '{"results":{"bindings":[]}}',
    );
  });

  it('stops at once on a failure that is not a timeout (a ban, a bad query)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wikidata-'));
    let calls = 0;
    const banned = (async () => {
      calls += 1;
      return new Response('', { status: 403 });
    }) as unknown as typeof fetch;
    await expect(fetchSights('XX', banned, async () => {}, dir)).rejects.toMatchObject({
      status: 403,
    });
    expect(calls).toBe(1);
  });

  it('merges the rows of one item and drops the unlabelled ones', () => {
    const row = (qid: string, label: string, extra: Record<string, string>) => ({
      item: { value: `http://www.wikidata.org/entity/${qid}` },
      itemLabel: { value: label },
      coord: { value: 'Point(100.5 13.75)' },
      links: { value: '40' },
      types: { value: 'Q839954,Q16970' },
      ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, { value: v }])),
    });
    const raw = JSON.stringify({
      results: {
        bindings: [
          row('Q1', 'Wat Pho', { parent: 'http://www.wikidata.org/entity/Q9' }),
          row('Q1', 'Wat Pho', { parent: 'http://www.wikidata.org/entity/Q8', wh: 'true' }),
          row('Q2', 'Q2', {}),
        ],
      },
    });
    const sights = parseSights(raw);
    expect(sights).toHaveLength(1);
    expect(sights[0]).toMatchObject({
      qid: 'Q1',
      lon: 100.5,
      lat: 13.75,
      links: 40,
      worldHeritage: true,
      parents: ['Q9', 'Q8'],
      types: ['Q839954', 'Q16970'],
    });
  });
});

describe('assembling a places file', () => {
  const box: [number, number, number, number] = [0, 0, 10, 10];
  const city = (n: number, extra: Partial<CityCandidate> = {}): CityCandidate => ({
    ref: `ne:${n}`,
    name: `Ville ${n}`,
    lon: n / 10,
    lat: 5,
    capital: false,
    labelRank: n,
    pop: 1000 - n,
    ...extra,
  });
  const sight = (qid: string, lon: number, extra: Partial<RawSight> = {}): RawSight => ({
    qid,
    name: `Site ${qid}`,
    lon,
    lat: 5,
    links: 50,
    worldHeritage: false,
    parents: [],
    types: ['Q570116'],
    french: true,
    ...extra,
  });

  it('puts the capital first and ranks the cities from 0', () => {
    const file = assemble('XX', [city(1), city(2, { capital: true }), city(3)], [], [box]);
    expect(file.places.map((p) => [p.name, p.kind, p.rank])).toEqual([
      ['Ville 2', 'capital', 0],
      ['Ville 1', 'city', 1],
      ['Ville 3', 'city', 2],
    ]);
  });

  it('rounds coordinates to 5 decimals', () => {
    const file = assemble('XX', [city(1, { lon: 1.123456789, lat: 2.987654321 })], [], [box]);
    expect(file.places[0]).toMatchObject({ lon: 1.12346, lat: 2.98765 });
  });

  it('caps the cities per subject and drops places outside every subject', () => {
    const cities = [city(1), city(2), city(3), city(4, { lon: 50 })];
    const file = assemble('XX', cities, [], [box], { cities: 2, sights: 40 });
    expect(file.places.map((p) => p.ref)).toEqual(['ne:1', 'ne:2']);
  });

  it('boosts World Heritage by a bounded amount of sitelinks, not unconditionally', () => {
    expect(HERITAGE_BOOST).toBeGreaterThan(0);
    const sights = [
      sight('Q1', 1, { links: 90 }),
      sight('Q2', 3, { links: 20, worldHeritage: true }),
      sight('Q3', 5, { links: 60, worldHeritage: true }),
      sight('Q4', 7, { links: 80 }),
    ];
    const file = assemble('XX', [], sights, [box]);
    expect(file.places.map((p) => [p.ref, p.rank])).toEqual([
      ['wd:Q1', 0],
      ['wd:Q4', 1],
      ['wd:Q3', 2],
      ['wd:Q2', 3],
    ]);
  });

  it('drops an item that is part of another candidate (P361)', () => {
    const sights = [
      sight('Q1', 1, { name: 'Grand ensemble', links: 90 }),
      sight('Q2', 4, { name: 'Une aile', links: 60, parents: ['Q1'] }),
      sight('Q3', 7, { name: 'Autre', links: 30, parents: ['Q999'] }),
    ];
    expect(assemble('XX', [], sights, [box]).places.map((p) => p.ref)).toEqual(['wd:Q1', 'wd:Q3']);
  });

  it('keeps one of two sights within 5 km sharing a main word, the better linked', () => {
    const sights = [
      sight('Q1', 1, { name: 'sanctuaire historique de Machu Picchu', links: 8 }),
      sight('Q2', 1.02, { name: 'Machu Picchu', links: 150 }),
      sight('Q3', 1.03, { name: 'Wat Arun', links: 60 }),
      sight('Q4', 1.04, { name: 'Wat Pho', links: 50 }),
      sight('Q5', 6, { name: 'Machu Picchu bis', links: 5 }),
    ];
    const refs = assemble('XX', [], sights, [box]).places.map((p) => p.ref);
    expect(refs).toEqual(['wd:Q2', 'wd:Q3', 'wd:Q4', 'wd:Q5']);
  });

  it('reads the main words of a name', () => {
    expect(mainWords("chemin de l'Inca au Machu Picchu")).toEqual(['inca', 'machu', 'picchu']);
    expect(mainWords('Wat Phra Kaeo')).toEqual(['kaeo']);
    expect(mainWords('île de Délos')).toEqual(['delos']);
  });

  it('merges serial parts: one sight per parent within 2 km, but far parts stay', () => {
    const near = [
      sight('Q1', 1, { parents: ['Q9'], links: 60 }),
      sight('Q2', 1.01, { parents: ['Q9'], links: 30 }),
    ];
    expect(assemble('XX', [], near, [box]).places.map((p) => p.ref)).toEqual(['wd:Q1']);
    const far = [sight('Q1', 1, { parents: ['Q9'] }), sight('Q2', 5, { parents: ['Q9'] })];
    expect(assemble('XX', [], far, [box]).places).toHaveLength(2);
  });

  it('keeps a city out of the sights, and a sight nearer than 1 km to a better one', () => {
    const cities = [city(1, { qid: 'Q100' })];
    const sights = [
      sight('Q100', 0.1, { types: ['Q515'] }),
      sight('Q200', 7, { types: ['Q515'], name: 'Ville voisine' }),
      sight('Q3', 3, { links: 80 }),
      sight('Q4', 3.002, { links: 40 }),
    ];
    const refs = assemble('XX', cities, sights, [box]).places.map((p) => p.ref);
    expect(refs).toEqual(['ne:1', 'wd:Q3', 'wd:Q200']);
    expect(
      assemble('XX', cities, sights, [box]).places.find((p) => p.ref === 'wd:Q200')?.category,
    ).toBe('ville');
  });
});

describe('the place overrides', () => {
  const base: MapPlacesFile = {
    iso: 'TH',
    places: [
      { ref: 'ne:1', kind: 'capital', name: 'Bangkok', lon: 100.5, lat: 13.75, rank: 0 },
      { ref: 'ne:2', kind: 'city', name: 'Chiang Mai', lon: 98.99, lat: 18.79, rank: 1 },
      { ref: 'wd:Q3', kind: 'sight', category: 'autre', name: 'Bruit', lon: 99, lat: 18, rank: 0 },
    ],
  };

  it('are applied last: rename, drop, add', () => {
    const overrides: PlacesOverrides = {
      TH: {
        rename: { 'ne:1': 'Krung Thep' },
        drop: ['wd:Q3'],
        add: [
          {
            ref: 'wd:Q4',
            kind: 'sight',
            category: 'plage',
            name: 'Railay',
            lon: 98.84,
            lat: 8.01,
            rank: 0,
          },
        ],
      },
      FR: { drop: ['ne:2'] },
    };
    const out = applyOverrides(base, overrides);
    expect(out.places.map((p) => [p.ref, p.name])).toEqual([
      ['ne:1', 'Krung Thep'],
      ['ne:2', 'Chiang Mai'],
      ['wd:Q4', 'Railay'],
    ]);
    expect(base.places[0]!.name).toBe('Bangkok');
    expect(applyOverrides(base, {})).toEqual(base);
  });

  it('renumbers the ranks of a list after a drop or an add', () => {
    const out = applyOverrides(base, {
      TH: {
        drop: ['wd:Q3'],
        add: [
          {
            ref: 'wd:Q4',
            kind: 'sight',
            category: 'plage',
            name: 'Railay',
            lon: 98.84,
            lat: 8.01,
            rank: 7,
          },
        ],
      },
    });
    expect(out.places.filter((p) => p.kind === 'sight').map((p) => p.rank)).toEqual([0]);
    expect(out.places.map((p) => p.rank)).toEqual([0, 1, 0]);
  });

  it('are committed as an object keyed by ISO, with only valid places', () => {
    const overrides = JSON.parse(read('places-overrides.json').toString('utf8')) as PlacesOverrides;
    for (const [iso, fix] of Object.entries(overrides)) {
      expect(subjectIsos).toContain(iso);
      for (const p of fix.add ?? []) expect(p.ref).toMatch(/^(ne:\d+|gn:\d+|wd:Q\d+)$/);
    }
  });
});

describe('resources/maps/places', () => {
  it('has a file for every ISO of the index, and nothing else', async () => {
    const files = (await readdir(join(MAPS_DIR, 'places'))).sort();
    expect(files).toEqual(subjectIsos.map((iso) => `${iso}.json`).sort());
  });

  it('lists Bangkok as the capital of Thailand, rank 0, and Chiang Mai as a city', () => {
    const { places } = placesFile('TH');
    const bangkok = places.find((p) => p.name === 'Bangkok');
    expect(bangkok).toMatchObject({ kind: 'capital', rank: 0 });
    expect(places.filter((p) => p.kind === 'capital')).toHaveLength(1);
    expect(places.find((p) => p.name === 'Chiang Mai')?.kind).toBe('city');
  });

  it('lists Machu Picchu in Peru as a heritage sight', () => {
    const machu = placesFile('PE').places.find((p) => p.name === 'Machu Picchu');
    expect(machu).toMatchObject({ kind: 'sight', category: 'patrimoine' });
    expect(machu?.ref).toMatch(/^wd:Q\d+$/);
  });

  it('keeps every place inside the bbox of a subject of its ISO', () => {
    for (const iso of subjectIsos) {
      const boxes = index.subjects.filter((s) => s.id.split('-')[0] === iso).map((s) => s.bbox);
      for (const place of placesFile(iso).places) {
        expect(
          boxes.some((box) => inBox(place, box)),
          `${iso} ${place.name}`,
        ).toBe(true);
      }
    }
  });

  it('gives the overseas departments of France places in the FR file', () => {
    const { places } = placesFile('FR');
    const within = (id: string) => {
      const box = entry(id).bbox;
      return places.filter((p) => inBox(p, box));
    };
    expect(within('FR-MET').length).toBeGreaterThan(20);
    expect(within('FR-GF').some((p) => p.name === 'Cayenne')).toBe(true);
    expect(within('FR-MQ').some((p) => p.name === 'Fort-de-France')).toBe(true);
    expect(within('FR-RE').length).toBeGreaterThan(0);
  });

  it('has no two sights closer than 300 m (assemble() keeps 1 km; hand-added ones may be closer)', () => {
    // The file carries no parent: assemble() keeps 1 km between sights; the overrides may add closer ones.
    for (const iso of subjectIsos) {
      const sights = placesFile(iso).places.filter((p) => p.kind === 'sight');
      for (const [i, a] of sights.entries()) {
        for (const b of sights.slice(i + 1)) {
          expect(
            haversineKm(a.lon, a.lat, b.lon, b.lat),
            `${iso} ${a.name} / ${b.name}`,
          ).toBeGreaterThan(0.3);
        }
      }
    }
  });

  it('is well formed: unique refs, French names, ranks from 0, 5 decimals, categories', () => {
    const categories = ['patrimoine', 'nature', 'plage', 'montagne', 'religieux', 'ville', 'autre'];
    for (const iso of subjectIsos) {
      const { places, iso: fileIso } = placesFile(iso);
      expect(fileIso).toBe(iso);
      expect(new Set(places.map((p) => p.ref)).size).toBe(places.length);
      for (const kind of ['city', 'sight'] as const) {
        const ranks = places
          .filter((p) => (kind === 'city' ? p.kind !== 'sight' : p.kind === 'sight'))
          .map((p) => p.rank)
          .sort((a, b) => a - b);
        expect(ranks, `${iso} ${kind} ranks`).toEqual(ranks.map((_, i) => i));
      }
      for (const p of places) {
        expect(p.name.trim(), `${iso} ${p.ref}`).not.toBe('');
        expect(p.ref).toMatch(/^(ne:\d+|gn:\d+|wd:Q\d+)$/);
        expect(Math.round(p.lon * 1e5) / 1e5).toBe(p.lon);
        expect(Math.round(p.lat * 1e5) / 1e5).toBe(p.lat);
        if (p.kind === 'sight') expect(categories).toContain(p.category);
      }
    }
  });

  it('keeps the files small', () => {
    for (const iso of subjectIsos) {
      expect(read(`places/${iso}.json`).length, `${iso} bytes`).toBeLessThan(60_000);
    }
  });
});

describe('the licence of the places', () => {
  it('lists the places files and credits Natural Earth, Wikidata and GeoNames', () => {
    const own = JSON.parse(readFileSync(join(MAPS_DIR, '../LICENCES.json'), 'utf8')) as {
      entries: { files: string[]; note?: string }[];
    };
    const maps = own.entries.find((e) => e.files.includes('maps/index.json'));
    expect(maps).toBeDefined();
    const listed = new Set(maps!.files);
    expect(listed.has('maps/places-overrides.json')).toBe(true);
    for (const iso of subjectIsos) expect(listed.has(`maps/places/${iso}.json`)).toBe(true);
    expect(maps!.note).toMatch(/Natural Earth populated places, public domain/);
    expect(maps!.note).toMatch(/Wikidata, CC0/);
    expect(maps!.note).toMatch(/GeoNames, CC BY 4\.0/);
  });
});

describe('the places of the dev countries', () => {
  const sights = (iso: string) => placesFile(iso).places.filter((p) => p.kind === 'sight');
  const names = (iso: string) => sights(iso).map((p) => p.name);

  it('lists the sights of Thailand a traveller knows', () => {
    expect(sights('TH').length).toBeGreaterThanOrEqual(30);
    expect(names('TH').some((n) => /Wat Arun|Grand Palais|Palais royal/i.test(n))).toBe(true);
    expect(names('TH').some((n) => /Phi Phi/i.test(n))).toBe(true);
  });

  it('lists an island among the sights of Greece', () => {
    expect(names('GR').some((n) => /Santorin|Mykonos|Crète/i.test(n))).toBe(true);
  });

  it('lists Machu Picchu once, and Lake Titicaca, in Peru', () => {
    expect(names('PE').filter((n) => /Machu Picchu/i.test(n))).toHaveLength(1);
    expect(names('PE').some((n) => /Titicaca/i.test(n))).toBe(true);
  });

  it('has no two sights within 5 km that share a main word', () => {
    for (const iso of subjectIsos) {
      const list = sights(iso);
      for (const [i, a] of list.entries()) {
        for (const b of list.slice(i + 1)) {
          if (haversineKm(a.lon, a.lat, b.lon, b.lat) >= 5) continue;
          const shared = mainWords(a.name).filter((w) => mainWords(b.name).includes(w));
          expect(shared, `${iso} ${a.name} / ${b.name}`).toEqual([]);
        }
      }
    }
  });

  it('names Sukhothai in French', () => {
    expect(names('TH').some((n) => /Historic Town/.test(n))).toBe(false);
    expect(names('TH')).toContain('Sukhothaï');
  });
});

describe('the GeoNames fallback', () => {
  const city = (id: number, country: string, fcode = 'PPL', pop = 6000): string =>
    [
      id,
      `City${id}`,
      `City${id}`,
      '',
      42.5,
      1.5,
      'P',
      fcode,
      country,
      '',
      '',
      '',
      '',
      '',
      pop,
    ].join('\t');
  const cities = [
    city(1, 'AD', 'PPLC', 22000),
    city(2, 'AD'),
    city(3, 'ES'),
    city(4, 'MQ'),
    city(5, 'FR'),
  ];
  const alt = (
    id: number,
    geo: number,
    lang: string,
    name: string,
    preferred = '',
    colloquial = '',
    historic = '',
  ): string => [id, geo, lang, name, preferred, '', colloquial, historic].join('\t');

  it('keeps the rows of one ISO, overseas codes under FR', async () => {
    expect((await geonamesRows(cities, 'AD')).map((c) => c[0])).toEqual(['1', '2']);
    expect((await geonamesRows(cities, 'FR')).map((c) => c[0])).toEqual(['4', '5']);
    expect(await geonamesRows(['too\tshort'], 'AD')).toEqual([]);
  });

  it('takes the preferred French name, skipping historic and colloquial ones', async () => {
    const lines = [
      alt(10, 1, 'fr', 'Andorre-la-Vieille'),
      alt(11, 1, 'fr', 'Andorra', '1'),
      alt(12, 1, 'en', 'Andorra the Old', '1'),
      alt(13, 2, 'fr', 'Vieux nom', '', '', '1'),
      alt(14, 2, 'fr', 'Surnom', '', '1'),
      alt(15, 3, 'fr', 'Hors liste', '1'),
    ];
    const names = await frenchNames(lines, new Set([1, 2]));
    expect([...names]).toEqual([[1, 'Andorra']]);
    const async = (async function* () {
      yield* lines;
    })();
    expect((await frenchNames(async, new Set([1]))).get(1)).toBe('Andorra');
  });

  it('builds candidates: French name, capital from PPLC, rank 99', async () => {
    const rows = await geonamesRows(cities, 'AD');
    const out = geonamesCandidates(rows, new Map([[1, 'Andorre-la-Vieille']]));
    expect(out[0]).toMatchObject({
      ref: 'gn:1',
      name: 'Andorre-la-Vieille',
      capital: true,
      labelRank: 99,
      pop: 22000,
      gnid: 1,
    });
    expect(out[1]).toMatchObject({ name: 'City2', capital: false });
  });

  it('adds only the cities Natural Earth does not list', () => {
    const known = [
      { ref: 'ne:1', name: 'A', lon: 1.5, lat: 42.5, capital: true, labelRank: 1, pop: 1, gnid: 7 },
    ];
    const extra = [
      { ref: 'gn:7', name: 'A', lon: 9, lat: 9, capital: false, labelRank: 99, pop: 1, gnid: 7 },
      {
        ref: 'gn:8',
        name: 'B',
        lon: 1.51,
        lat: 42.5,
        capital: false,
        labelRank: 99,
        pop: 1,
        gnid: 8,
      },
      {
        ref: 'gn:9',
        name: 'C',
        lon: 2.5,
        lat: 42.5,
        capital: false,
        labelRank: 99,
        pop: 1,
        gnid: 9,
      },
    ];
    expect(newCities(known, extra).map((c) => c.ref)).toEqual(['gn:9']);
  });

  // The map build runs on Linux; Windows (and its CI image since December 2026) has no `unzip`.
  const itUnzip = it.skipIf(process.platform === 'win32');

  itUnzip('throws a clear error when unzip fails', async () => {
    const lines: string[] = [];
    await expect(async () => {
      for await (const line of unzipLines('/nonexistent/none.zip', 'x.txt')) lines.push(line);
    }).rejects.toThrow(/unzip .* failed \(exit/);
  });

  /** A one-member zip (stored, no compression), written without any external tool. */
  const zipOf = (member: string, text: string): Buffer => {
    const name = Buffer.from(member);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const head = (sig: number, size: number): Buffer => {
      const b = Buffer.alloc(size);
      b.writeUInt32LE(sig, 0);
      return b;
    };
    const local = head(0x04034b50, 30);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = head(0x02014b50, 46);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    const offset = local.length + name.length + data.length;
    const end = head(0x06054b50, 22);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(central.length + name.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([local, name, data, central, name, end]);
  };

  itUnzip('reads a member of a zip', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gn-'));
    await saveText(join(dir, 'a.zip'), zipOf('a.txt', 'one\ntwo\n'));
    const lines: string[] = [];
    for await (const line of unzipLines(join(dir, 'a.zip'), 'a.txt')) lines.push(line);
    expect(lines).toEqual(['one', 'two']);
  });

  itUnzip('geonamesCities: unzips, filters the ISO, applies French names, offline', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gn-'));
    // The zips are already in `dir`, so nothing is downloaded.
    await saveText(join(dir, 'cities5000.zip'), zipOf('cities5000.txt', cities.join('\n') + '\n'));
    await saveText(
      join(dir, 'alternateNamesV2.zip'),
      zipOf(
        'alternateNamesV2.txt',
        [alt(10, 1, 'fr', 'Andorre-la-Vieille', '1'), alt(11, 3, 'fr', 'Hors liste')].join('\n') +
          '\n',
      ),
    );
    const out = await geonamesCities('AD', dir);
    expect(out.map((c) => [c.ref, c.name, c.capital])).toEqual([
      ['gn:1', 'Andorre-la-Vieille', true],
      ['gn:2', 'City2', false],
    ]);
    expect(await geonamesCities('ZZ', dir)).toEqual([]);
  });
});

const box = (id: string, x: number, y: number, size: number): Feature => ({
  type: 'Feature',
  properties: { id, name: `Région ${id}` },
  geometry: { type: 'Polygon', coordinates: [square(x, y, size)] },
});

describe('overlapping regions', () => {
  const ids = (features: Feature[]): string[] => features.map((f) => String(f.properties.id));
  const find = (features: Feature[], id: string): Feature => {
    const found = features.find((f) => f.properties.id === id);
    if (!found) throw new Error(`no region ${id}`);
    return found;
  };
  const holes = (f: Feature): number =>
    polygonsOf(f.geometry).reduce((n, polygon) => n + polygon.length - 1, 0);

  it('leaves a clean tiling as it is', async () => {
    const tiling = [box('a', 0, 0, 1), box('b', 1, 0, 1), box('c', 0, 1, 1), box('d', 1, 1, 1)];
    const result = await cutOverlappingRegions(tiling);
    expect(result.regions).toBe(tiling);
    expect(result.cuts).toEqual([]);
    expect(result.dropped).toEqual([]);
    expect(result.ratio).toBeCloseTo(1, 3);
  });

  it('cuts a region that lies inside another out of it, and keeps both (Alaska)', async () => {
    const regions = [box('borough', 0, 0, 10), box('inside', 2, 2, 1), box('other', 20, 0, 4)];
    const before = featureAreaKm2(find(regions, 'borough'));
    const result = await cutOverlappingRegions(regions);
    expect(ids(result.regions)).toEqual(['borough', 'inside', 'other']);
    expect(result.dropped).toEqual([]);
    expect(result.cuts).toHaveLength(1);
    expect(result.cuts[0]).toMatchObject({ id: 'borough', by: [{ id: 'inside' }] });
    // the container has a hole where the region lies, and lost exactly its area
    const borough = find(result.regions, 'borough');
    expect(holes(borough)).toBe(1);
    const inside = featureAreaKm2(find(regions, 'inside'));
    expect(featureAreaKm2(borough)).toBeCloseTo(before - inside, 0);
    // the other regions are untouched, ids and names too
    expect(find(result.regions, 'inside')).toBe(find(regions, 'inside'));
    expect(borough.properties).toEqual({ id: 'borough', name: 'Région borough' });
    expect(result.ratio).toBeGreaterThan(1.002);
    expect(result.ratioAfter).toBeCloseTo(1, 3);
  });

  it('reduces a parent that its children only partly cover, and keeps the children', async () => {
    const parent = box('parent', 0, 0, 10);
    const children = [box('c1', 0, 0, 5), box('c2', 5, 0, 5)];
    const result = await cutOverlappingRegions([parent, ...children]);
    expect(ids(result.regions)).toEqual(['parent', 'c1', 'c2']);
    expect(result.cuts[0]).toMatchObject({ id: 'parent' });
    expect(result.cuts[0]?.by.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(result.cuts[0]?.left).toBeCloseTo(0.5, 2);
    expect(find(result.regions, 'c1')).toBe(children[0]);
    expect(result.ratioAfter).toBeCloseTo(1, 3);
  });

  it('drops a parent that its children tile (under 1 % left), and says so', async () => {
    const parent = box('parent', 0, 0, 10);
    const children = [
      box('c1', 0, 0, 5),
      box('c2', 5, 0, 5),
      box('c3', 0, 5, 5),
      box('c4', 5, 5, 5),
    ];
    const result = await cutOverlappingRegions([parent, ...children]);
    expect(ids(result.regions)).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(result.dropped).toEqual([
      { id: 'parent', name: 'Région parent', left: expect.any(Number) },
    ]);
    expect(result.dropped[0]?.left).toBeLessThan(0.01);
    expect(result.cuts).toEqual([]);
    expect(result.ratio).toBeCloseTo(2, 1);
    expect(result.ratioAfter).toBeCloseTo(1, 3);
  });

  it('cuts nested regions from the top: the container loses both the child and the grandchild', async () => {
    const chain = [box('grand', 0, 0, 8), box('mid', 1, 1, 4), box('leaf', 2, 2, 1)];
    const result = await cutOverlappingRegions(chain);
    expect(ids(result.regions)).toEqual(['grand', 'mid', 'leaf']);
    const area = (id: string): number => featureAreaKm2(find(result.regions, id));
    const whole = (id: string): number => featureAreaKm2(find(chain, id));
    expect(area('grand')).toBeCloseTo(whole('grand') - whole('mid'), 0);
    expect(area('mid')).toBeCloseTo(whole('mid') - whole('leaf'), 0);
    expect(area('leaf')).toBeCloseTo(whole('leaf'), 0);
    expect(result.ratioAfter).toBeCloseTo(1, 3);
  });

  it('cuts a region only when it lies at least 90 % inside the other', async () => {
    const container = box('container', 0, 0, 10);
    // 1 x 1 squares: one 95 % inside (sticking out by 5 %), one 80 % inside
    const mostly = box('mostly', 9.05, 4, 1);
    const half = box('partly', 9.2, 6, 1);
    const result = await cutOverlappingRegions([container, mostly, half]);
    expect(result.cuts.map((c) => c.by.map((b) => b.id))).toEqual([['mostly']]);
    // the squares themselves are not touched, the part of "mostly" that sticks out included
    expect(find(result.regions, 'mostly')).toBe(mostly);
    expect(find(result.regions, 'partly')).toBe(half);
  });

  it('never drops a duplicate twice: one of the two goes', async () => {
    const twins = await cutOverlappingRegions([box('x', 0, 0, 2), box('y', 0, 0, 2)]);
    expect(ids(twins.regions)).toEqual(['x']);
    expect(twins.dropped.map((d) => d.id)).toEqual(['y']);
  });

  it('ignores an overlap within the 0.2 % tolerance, and one that is no containment', async () => {
    const sliver = [box('a', 0, 0, 1), box('b', 0.9995, 0, 1)];
    expect((await cutOverlappingRegions(sliver)).cuts).toEqual([]);
    const halves = await cutOverlappingRegions([box('a', 0, 0, 2), box('b', 1, 0, 2)]);
    expect(halves.cuts).toEqual([]);
    expect(halves.dropped).toEqual([]);
    expect(halves.ratioAfter).toBeGreaterThan(1.002); // reported, not "fixed"
  });

  it('does not count the gap between four boxes around an empty centre as covered', async () => {
    // a pinwheel in a 3 x 3 square: each rectangle is 2 x 1, the 1 x 1 centre belongs to none
    const rect = (id: string, x0: number, y0: number, x1: number, y1: number): Feature => ({
      type: 'Feature',
      properties: { id, name: `Région ${id}` },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [x0, y0],
            [x0, y1],
            [x1, y1],
            [x1, y0],
            [x0, y0],
          ],
        ],
      },
    });
    const pinwheel = [
      rect('south', 0, 0, 2, 1),
      rect('east', 2, 0, 3, 2),
      rect('north', 1, 2, 3, 3),
      rect('west', 0, 1, 1, 3),
    ];
    const clean = await cutOverlappingRegions(pinwheel);
    expect(clean.regions).toBe(pinwheel);
    expect(clean.ratio).toBeCloseTo(1, 3);
    // a real overlap (3 % of the covered area) must not hide behind the hole (11 % of the square)
    const small = rect('small', 1.2, 2.2, 1.7, 2.7); // inside "north"
    const result = await cutOverlappingRegions([...pinwheel, small]);
    expect(result.ratio).toBeCloseTo(8.25 / 8, 3);
    expect(result.cuts).toHaveLength(1);
    expect(result.cuts[0]).toMatchObject({ id: 'north', by: [{ id: 'small' }] });
    expect(result.ratioAfter).toBeCloseTo(1, 3);
  });

  it('handles zero or one region', async () => {
    expect((await cutOverlappingRegions([])).regions).toEqual([]);
    expect((await cutOverlappingRegions([box('a', 0, 0, 1)])).regions).toHaveLength(1);
  });
});

describe('the perspectives cache', () => {
  it('is named after the mapping version, never the file an older mapping wrote', () => {
    expect(perspectivesCacheFile()).toBe(`perspectives-v${PERSPECTIVES_VERSION}.json`);
    expect(perspectivesCacheFile()).not.toBe('perspectives.json');
    expect(perspectivesCacheFile(PERSPECTIVES_VERSION + 1)).not.toBe(perspectivesCacheFile());
  });
});

describe('the perspectives of the divisions', () => {
  const ids = (features: Feature[]): string[] => features.map((f) => String(f.properties.id));
  const persp = (mode: 'accepted_by' | 'disputed_by', ...countries: string[]) => ({
    mode,
    countries,
  });

  it('accepts a division without perspectives, one accepted by the country, one not disputed by it', () => {
    expect(acceptedBy(null, 'IN')).toBe(true);
    expect(acceptedBy(undefined, 'IN')).toBe(true);
    expect(acceptedBy(persp('accepted_by', 'IN', 'BT'), 'IN')).toBe(true);
    expect(acceptedBy(persp('disputed_by', 'CN'), 'IN')).toBe(true);
  });

  it('rejects a division accepted only by others, or disputed by the country', () => {
    expect(acceptedBy(persp('accepted_by', 'CN'), 'IN')).toBe(false);
    expect(acceptedBy(persp('disputed_by', 'IN', 'BT'), 'IN')).toBe(false);
    expect(acceptedBy(persp('accepted_by'), 'IN')).toBe(false); // accepted by nobody
  });

  const known = [
    {
      country: 'IN',
      id: 'south-tibet',
      subtype: 'region',
      perspectives: persp('accepted_by', 'CN'),
    },
    { country: 'IN', id: 'IN-XX', subtype: 'region', perspectives: persp('disputed_by', 'IN') },
    { country: 'IN', id: 'by-india', subtype: 'region', perspectives: persp('accepted_by', 'IN') },
    // the same id under another country is another division
    {
      country: 'CN',
      id: 'claim-of-cn',
      subtype: 'region',
      perspectives: persp('accepted_by', 'CN'),
    },
  ];
  const feature = (id: string): Feature => box(id, 0, 0, 1);

  it('keeps the divisions of the subject country, in order, and lists those it left out', () => {
    const rows = ['IN-AR', 'south-tibet', 'IN-XX', 'by-india', 'claim-of-cn'].map(feature);
    const { kept, left } = keepOwnPerspective(rows, 'IN', known);
    expect(kept.map((f) => f.properties.id)).toEqual(['IN-AR', 'by-india', 'claim-of-cn']);
    expect(left.map((l) => [l.feature.properties.id, l.perspectives.mode])).toEqual([
      ['south-tibet', 'accepted_by'],
      ['IN-XX', 'disputed_by'],
    ]);
    // seen from CN, South Tibet is accepted
    expect(
      keepOwnPerspective([feature('south-tibet')], 'CN', [
        {
          country: 'CN',
          id: 'south-tibet',
          subtype: 'region',
          perspectives: persp('accepted_by', 'CN'),
        },
      ]).left,
    ).toEqual([]);
  });

  it('accepts a division when any viewer does: the department and its sovereign', () => {
    const byFrance = persp('accepted_by', 'FR');
    expect(acceptedBy(byFrance, 'MQ')).toBe(false);
    expect(acceptedBy(byFrance, ['MQ', 'FR'])).toBe(true);
    const disputedByFrance = persp('disputed_by', 'FR');
    expect(acceptedBy(disputedByFrance, 'MQ')).toBe(true);
    expect(acceptedBy(disputedByFrance, ['MQ', 'FR'])).toBe(false);
  });

  it('names the viewers of a subject: its own code, and France for an overseas department', () => {
    const defs = subjectDefs(
      ['FR', 'MQ', 'RE', 'HK', 'US'].map((country) => ({
        id: country,
        country,
        subtype:
          country === 'HK' || country === 'MQ' || country === 'RE' ? 'dependency' : 'country',
        nameFr: null,
        namePrimary: country,
        nameEn: null,
        bbox: [0, 0, 1, 1] as [number, number, number, number],
      })),
    );
    const viewers = Object.fromEntries(defs.map((d) => [d.id, viewersOf(d)]));
    expect(viewers).toMatchObject({
      'FR-MET': ['FR'],
      'FR-MQ': ['MQ', 'FR'],
      'FR-RE': ['RE', 'FR'],
      HK: ['HK', 'CN'],
      US: ['US'],
      'US-AK': ['US'],
    });
  });

  it('gives every dependency of the catalogue a sovereign, and views through it', () => {
    const fixture = JSON.parse(
      readFileSync(new URL('./dependencies-2026-10-21.0.json', import.meta.url), 'utf8'),
    ) as { overture: string; dependencies: string[] };
    // A release bump without a new fixture must fail here.
    expect(fixture.overture).toBe(OVERTURE_RELEASE);
    const catalogFile = join(CACHE_DIR, `overture-${fixture.overture}`, 'catalog.json');
    if (existsSync(catalogFile)) {
      const cached = JSON.parse(readFileSync(catalogFile, 'utf8')) as CatalogEntry[];
      const codes = cached.filter((e) => e.subtype === 'dependency').map((e) => e.country);
      expect([...codes].sort()).toEqual(fixture.dependencies);
    }
    const entries: CatalogEntry[] = fixture.dependencies.map((country) => ({
      id: country,
      country,
      subtype: 'dependency' as const,
      nameFr: null,
      namePrimary: country,
      nameEn: null,
      bbox: [0, 0, 1, 1] as [number, number, number, number],
    }));
    const dependencies = subjectDefs(entries);
    expect(dependencies.length).toBe(fixture.dependencies.length);
    expect(dependencies.filter((d) => !SOVEREIGN_OF[d.country]).map((d) => d.id)).toEqual([]);
    for (const def of dependencies) {
      expect(viewersOf(def)).toEqual([def.country, SOVEREIGN_OF[def.country]]);
    }
    const byId = Object.fromEntries(dependencies.map((d) => [d.id, viewersOf(d)]));
    for (const [id, viewers] of Object.entries({
      MO: ['MO', 'CN'],
      GI: ['GI', 'GB'],
      PF: ['PF', 'FR'],
      NC: ['NC', 'FR'],
      AW: ['AW', 'NL'],
      GL: ['GL', 'DK'],
      PR: ['PR', 'US'],
    })) {
      expect(byId[id]).toEqual(viewers);
    }
  });

  it('keeps a Hong Kong division accepted by China', () => {
    const [hk] = subjectDefs([
      {
        id: 'HK',
        country: 'HK',
        subtype: 'dependency',
        nameFr: null,
        namePrimary: 'HK',
        nameEn: null,
        bbox: [0, 0, 1, 1],
      },
    ]);
    const hkKnown = [
      { country: 'HK', id: 'by-cn', subtype: 'region', perspectives: persp('accepted_by', 'CN') },
    ];
    const { kept } = keepOwnPerspective(
      [feature('by-cn'), feature('plain')],
      'HK',
      hkKnown,
      viewersOf(hk as SubjectDef),
    );
    expect(kept.map((f) => f.properties.id)).toEqual(['by-cn', 'plain']);
    expect(keepOwnPerspective([feature('by-cn')], 'HK', hkKnown).kept).toEqual([]);
  });

  it('keeps an overseas department whose division is accepted by France, leaves it out if France disputes it', () => {
    const entries = [
      { country: 'MQ', id: 'by-fr', subtype: 'region', perspectives: persp('accepted_by', 'FR') },
      { country: 'MQ', id: 'vs-fr', subtype: 'region', perspectives: persp('disputed_by', 'FR') },
    ];
    const rows = ['by-fr', 'vs-fr', 'plain'].map(feature);
    const own = keepOwnPerspective(rows, 'MQ', entries); // its own code only: by-fr would go
    expect(own.kept.map((f) => f.properties.id)).toEqual(['vs-fr', 'plain']);
    const withFrance = keepOwnPerspective(rows, 'MQ', entries, ['MQ', 'FR']);
    expect(withFrance.kept.map((f) => f.properties.id)).toEqual(['by-fr', 'plain']);
    expect(withFrance.left.map((l) => l.feature.properties.id)).toEqual(['vs-fr']);
  });

  describe('the entries of the Overture rows', () => {
    const row = (over: Record<string, unknown>) => ({
      id: 'area-1',
      region: null as string | null,
      country: 'IN',
      subtype: 'region',
      mode: 'accepted_by' as const,
      countries: ['CN'],
      ...over,
    });

    it('registers a region by its area id and by its ISO 3166-2 code', () => {
      const entries = perspectiveEntries([row({ region: 'IN-XX' })]);
      expect(entries.map((e) => e.id)).toEqual(['area-1', 'IN-XX']);
      expect(entries.every((e) => e.subtype === 'region' && e.country === 'IN')).toBe(true);
      expect(entries[0]?.perspectives).toEqual({ mode: 'accepted_by', countries: ['CN'] });
    });

    it('registers a region without a code by its area id only', () => {
      expect(perspectiveEntries([row({})]).map((e) => e.id)).toEqual(['area-1']);
    });

    it('never registers the region code of a county: it is the code of the region around it', () => {
      const entries = perspectiveEntries([
        row({ id: 'county-1', subtype: 'county', region: 'IN-AR' }),
        row({ id: 'town-1', subtype: 'locality', region: 'IN-AR' }),
      ]);
      expect(entries.map((e) => e.id)).toEqual(['county-1', 'town-1']);
      // so the real region, named by its code in the ISO-id mode, stays
      const { kept, left } = keepOwnPerspective(
        [feature('IN-AR'), feature('IN-AS')],
        'IN',
        entries,
      );
      expect(kept.map((f) => f.properties.id)).toEqual(['IN-AR', 'IN-AS']);
      expect(left).toEqual([]);
    });
  });

  it('reports an override that matches no division of its level (an area given a new id)', () => {
    const rows = ['06a778a5'].map(feature);
    const stale = unmatchedOverrides(rows, 'IN', 'region', PERSPECTIVE_OVERRIDES);
    expect(stale.map((o) => o.id)).toEqual(['62e7b386-6708-4787-94d4-90c20cbbf7f8']);
    const present = [feature('62e7b386-6708-4787-94d4-90c20cbbf7f8')];
    expect(unmatchedOverrides(present, 'IN', 'region', PERSPECTIVE_OVERRIDES)).toEqual([]);
    // another country, or another level, is not this override's business
    expect(unmatchedOverrides(rows, 'CN', 'region', PERSPECTIVE_OVERRIDES)).toEqual([]);
    expect(unmatchedOverrides(rows, 'IN', 'county', PERSPECTIVE_OVERRIDES)).toEqual([]);
  });

  it('warns when the filter removes every division of a level, or more than 20 % of them', () => {
    expect(filterWarning(36, 0)).toBeNull();
    expect(filterWarning(37, 1)).toBeNull(); // South Tibet among India's regions
    expect(filterWarning(10, 2)).toBeNull(); // exactly 20 %
    expect(filterWarning(10, 3)).toMatch(/30 % .*more than 20 %/);
    expect(filterWarning(5, 5)).toMatch(/every one/);
    expect(filterWarning(0, 0)).toBeNull(); // nothing there to remove
  });

  it('knows the Chinese South Tibet that the world run found among the regions of India', () => {
    const southTibet = '62e7b386-6708-4787-94d4-90c20cbbf7f8';
    const { kept, left } = keepOwnPerspective(
      [feature('06a778a5-2107-4114-b086-c2f45550ddeb'), feature(southTibet)],
      'IN',
      PERSPECTIVE_OVERRIDES,
    );
    expect(kept.map((f) => f.properties.id)).toEqual(['06a778a5-2107-4114-b086-c2f45550ddeb']);
    expect(left.map((l) => l.feature.properties.id)).toEqual([southTibet]);
  });

  it('keeps Arunachal Pradesh whole, where the Chinese claim over it used to cut it to 18 %', async () => {
    // Arunachal Pradesh 10 x 10, "South Tibet" over 82 % of it, as in the world run
    const arunachal = box('IN-AR', 0, 0, 10);
    const southTibet: Feature = {
      ...box('south-tibet', 0, 0, 10),
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [0, 10],
            [8.2, 10],
            [8.2, 0],
            [0, 0],
          ],
        ],
      },
    };
    const assam = box('IN-AS', 10, 0, 10);
    const rows = [arunachal, southTibet, assam];

    // without the filter: the larger region is cut by the one inside it
    const before = await cutOverlappingRegions(rows);
    expect(before.cuts[0]).toMatchObject({ id: 'IN-AR', by: [{ id: 'south-tibet' }] });
    expect(before.cuts[0]?.left).toBeLessThan(0.2);

    const { kept } = keepOwnPerspective(rows, 'IN', [
      {
        country: 'IN',
        id: 'south-tibet',
        subtype: 'region',
        perspectives: persp('accepted_by', 'CN'),
      },
    ]);
    const after = await cutOverlappingRegions(kept);
    expect(ids(after.regions)).toEqual(['IN-AR', 'IN-AS']);
    expect(after.cuts).toEqual([]); // nothing cut: the regions tile
    expect(after.regions).toBe(kept);
    expect(after.regions[0]).toBe(arunachal); // the very same polygon
  });

  /** The tiling of a parent by its districts (Azerbaijan's Nakhchivan): the parent goes, nothing is lost. */
  it('lets the districts replace a parent they tile, and the land does not change', async () => {
    const parent = box('AZ-NX', 0, 0, 2);
    const districts = [
      box('d1', 0, 0, 1),
      box('d2', 1, 0, 1),
      box('d3', 0, 1, 1),
      box('d4', 1, 1, 1),
    ];
    const result = await cutOverlappingRegions([parent, ...districts]);
    expect(result.dropped.map((d) => d.id)).toEqual(['AZ-NX']);
    expect(result.dropped[0]?.left).toBeLessThan(0.0001);
    const covered = (list: Feature[]): number =>
      list.reduce((sum, f) => sum + featureAreaKm2(f), 0);
    expect(covered(result.regions)).toBeCloseTo(featureAreaKm2(parent), 0);
  });
});

describe('the steps of `all`', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });
  const quiet = (): void => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  };
  const steps = (calls: string[], failing: string[] = []) => ({
    boundaries: async () => {
      calls.push('boundaries');
      if (failing.includes('boundaries')) throw new Error('boundaries broke');
    },
    places: async () => {
      calls.push('places');
      if (failing.includes('places')) throw new Error('wikidata down');
      return [];
    },
    packs: async () => {
      calls.push('packs');
    },
  });

  it('runs boundaries, places, packs, in that order', async () => {
    quiet();
    const calls: string[] = [];
    await runSteps(steps(calls));
    expect(calls).toEqual(['boundaries', 'places', 'packs']);
    expect(process.exitCode).toBeFalsy();
  });

  it('still runs packs when places throws, and exits non-zero', async () => {
    quiet();
    const calls: string[] = [];
    await runSteps(steps(calls, ['places']));
    expect(calls).toEqual(['boundaries', 'places', 'packs']);
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/places FAILED: .*wikidata down/s),
    );
  });

  it('stops at once when boundaries fails: no places, no packs', async () => {
    quiet();
    const calls: string[] = [];
    await expect(runSteps(steps(calls, ['boundaries']))).rejects.toThrow('boundaries broke');
    expect(calls).toEqual(['boundaries']);
  });
});

describe('the size report', () => {
  it('warns when the base is over 25 MB, and does not fail the run (the limit is lifted)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sizes-'));
    const dirs = mapDirs(join(root, 'maps'), join(root, 'out'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await mkdir(dirs.subjects, { recursive: true });
      await saveText(join(dirs.subjects, 'BIG.topo.json'), '');
      await truncate(join(dirs.subjects, 'BIG.topo.json'), BASE_BUDGET_BYTES + 1); // sparse
      await saveText(indexFile(dirs), '{}');
      await reportSizes(dirs);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^WARNING: the base files are/));
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^base \(subjects/));
      expect(process.exitCode).toBeFalsy();
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('the pack mode', () => {
  it('keeps finest up to 3 x the per-region size, per-region above', () => {
    expect(pickPackMode(300, 100)).toBe('finest');
    expect(pickPackMode(301, 100)).toBe('per-region');
    expect(pickPackMode(100, 100)).toBe('finest');
  });

  it('builds both, keeps the pick, and reports the ratio; a forced mode builds only that one', async () => {
    const sized = (bytes: number) =>
      ({ type: 'Topology', objects: {}, pad: 'x'.repeat(bytes) }) as unknown as Topology;
    const calls: string[] = [];
    const fake = (async (_regions: Feature[], mode: PackMode) => {
      calls.push(mode);
      return sized(mode === 'finest' ? 4000 : 1000);
    }) as typeof buildPack;
    const best = await buildBestPack([], undefined, fake);
    expect(calls.sort()).toEqual(['finest', 'per-region']);
    expect(best.mode).toBe('per-region');
    expect(best.ratio).toBeGreaterThan(3);
    expect(best.json.length).toBeLessThan(2000);
    calls.length = 0;
    const forced = await buildBestPack([], 'finest', fake);
    expect(calls).toEqual(['finest']);
    expect(forced).toMatchObject({ mode: 'finest', ratio: null });
    expect(forced.json.length).toBeGreaterThan(4000);
  });
});

describe('the places of a country that Wikidata did not fully answer', () => {
  it('are not built from the classes that did answer: the country is skipped and named', async () => {
    const incomplete = async (): Promise<string[]> => {
      throw new IncompleteSightsError('FR', ['church-Q16970', 'museum-Q33506']);
    };
    const result = await sightsOf('FR', incomplete);
    expect(result).toEqual({ skipped: { iso: 'FR', classes: ['church-Q16970', 'museum-Q33506'] } });
    expect(skippedLines([{ iso: 'FR', classes: ['church-Q16970', 'museum-Q33506'] }])).toEqual([
      '  FR: no Wikidata answer for church-Q16970, museum-Q33506; places/FR.json not written',
    ]);
  });

  it('are built from the rows when every class answered, and any other failure still throws', async () => {
    const answered = async (): Promise<string[]> => [
      JSON.stringify({
        results: {
          bindings: [
            {
              item: { value: 'http://www.wikidata.org/entity/Q1' },
              itemLabel: { value: 'Angkor' },
              coord: { value: 'Point(103.86 13.41)' },
              links: { value: '99' },
            },
          ],
        },
      }),
    ];
    const found = await sightsOf('KH', answered);
    expect('sights' in found && found.sights.map((s) => s.name)).toEqual(['Angkor']);
    const banned = async (): Promise<string[]> => {
      throw new Error('wikidata: HTTP 403');
    };
    await expect(sightsOf('KH', banned)).rejects.toThrow('HTTP 403');
  });

  it('gives one places file per ISO: the overseas departments share FR', () => {
    expect(
      isosOf([{ id: 'FR-MET' }, { id: 'FR-MQ' }, { id: 'US' }, { id: 'US-AK' }, { id: 'TH' }]),
    ).toEqual(['FR', 'US', 'TH']);
  });
});

describe('the world far context', () => {
  const worldFile = (): {
    arcs: number[][][];
    transform: { scale: number[]; translate: number[] };
    objects: Record<string, { type: string; geometries: { type: string; arcs: unknown }[] }>;
  } => JSON.parse(read('world.topo.json').toString('utf8'));

  it('builds a TopoJSON with one land object from a Natural Earth collection', async () => {
    const land: Feature = {
      type: 'Feature',
      properties: { featurecla: 'Land' },
      geometry: { type: 'Polygon', coordinates: [square(10, 10, 20)] },
    };
    const islet: Feature = {
      type: 'Feature',
      properties: { featurecla: 'Land' },
      geometry: { type: 'Polygon', coordinates: [square(50, 50, 0.01)] },
    };
    const topology = await buildWorld({ type: 'FeatureCollection', features: [land, islet] });
    expect(Object.keys(topology.objects)).toEqual(['land']);
    expect(topology.objects.land?.geometries.length).toBeGreaterThan(0);
    expect(topology.transform).toBeDefined();
  });

  it('pins the source to the Natural Earth commit of the lakes', () => {
    expect(WORLD_LAND_URL).toContain(`/${NATURAL_EARTH_COMMIT}/`);
    expect(WORLD_LAND_URL).toMatch(/ne_(10|50)m_land\.geojson$/);
  });

  it('is written: one land object, and only Antarctica and Afro-Eurasia wider than 180 degrees', () => {
    const topology = worldFile();
    expect(Object.keys(topology.objects)).toEqual(['land']);
    const { scale, translate } = topology.transform;
    // box [lon0, lat0, lon1, lat1] of each arc, after delta decoding
    const boxOf = (arc: number[][]): number[] => {
      let x = 0;
      let y = 0;
      const box = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [dx = 0, dy = 0] of arc) {
        x += dx;
        y += dy;
        const lon = x * (scale[0] ?? 1) + (translate[0] ?? 0);
        const lat = y * (scale[1] ?? 1) + (translate[1] ?? 0);
        box[0] = Math.min(box[0]!, lon);
        box[1] = Math.min(box[1]!, lat);
        box[2] = Math.max(box[2]!, lon);
        box[3] = Math.max(box[3]!, lat);
      }
      return box;
    };
    const boxes = topology.arcs.map(boxOf);
    const rings: number[][][] = [];
    const walk = (a: unknown, depth: number): void => {
      if (depth === 0) rings.push(a as number[][]);
      else (a as unknown[]).forEach((x) => walk(x, depth - 1));
    };
    for (const g of topology.objects.land!.geometries) {
      if (g.type === 'Polygon') walk(g.arcs, 1);
      else walk(g.arcs, 2);
    }
    expect(rings.length).toBeGreaterThan(100);
    const wide = rings
      .map((ring) => {
        const b = ring.flat().map((i) => boxes[i < 0 ? ~i : i] as number[]);
        return [
          Math.min(...b.map((x) => x[0]!)),
          Math.min(...b.map((x) => x[1]!)),
          Math.max(...b.map((x) => x[2]!)),
          Math.max(...b.map((x) => x[3]!)),
        ] as [number, number, number, number];
      })
      .filter(([lo, , hi]) => hi - lo > 180);
    // Antarctica reaches the pole, so its ring runs along the whole width; Afro-Eurasia (Africa joins
    // Eurasia at Suez) runs from Cape Verde's longitude to Chukotka at 180: neither is a stripe
    const antarctica = wide.filter(([, , , north]) => north < -60);
    const afroEurasia = wide.filter(([lo, , hi, north]) => north > 70 && lo < -15 && hi > 179);
    expect(antarctica).toHaveLength(1);
    expect(afroEurasia).toHaveLength(1);
    expect(wide).toHaveLength(2);
  });

  it('is declared in LICENCES.json as Natural Earth, public domain', () => {
    const own = JSON.parse(readFileSync(join(MAPS_DIR, '../LICENCES.json'), 'utf8')) as {
      entries: {
        files: string[];
        source: string;
        licence: string;
        requiresAttribution?: boolean;
      }[];
    };
    const found = own.entries.find((e) => e.files.includes('maps/world.topo.json'));
    expect(found?.source).toMatch(/Natural Earth/);
    expect(found?.licence).toMatch(/public domain/i);
    expect(found?.files).toEqual(['maps/world.topo.json']);
  });

  it('runs the world step first in `all` when there is one', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const calls: string[] = [];
    await runSteps({
      world: async () => {
        calls.push('world');
      },
      boundaries: async () => {
        calls.push('boundaries');
      },
      places: async () => {
        calls.push('places');
        return [];
      },
      packs: async () => {
        calls.push('packs');
      },
    });
    expect(calls).toEqual(['world', 'boundaries', 'places', 'packs']);
    vi.restoreAllMocks();
  });
});
