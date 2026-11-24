import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { routeFixture, type RouteFixture } from '#testing/fixtures/route-fixture';
import { parseArgs } from '#util/args';
import { MAP_OPTIONS, mapCommand } from '#cli/commands/search/search';
import { rankTerms, buildMap, LIST_FLOOR, MAP_LEGEND, TOP_ROWS } from './map.ts';


const project = { id: 'app', root: '.', paths: [], ecosystem: { languages: ['typescript'], frameworks: [], packageManager: null }, include: [], exclude: [], commands: {}, packs: [], checks: {}, policyFiles: [] } as never;
const PROMPT = ['shortlist', 'harvest', 'shortlist'];

async function repo(extra: Record<string, string> = {}): Promise<RouteFixture> {
  const fx = await routeFixture({ routes: {} });
  const files: Record<string, string> = {
    'src/cart/cart.service.ts': 'export class CartService {\n  addItem(sku: string) { return applyDiscount(sku); }\n}\nexport function applyDiscount(sku: string) { return sku; }\n',
    'src/cart/discount.ts': 'export function applyDiscount(sku: string, rate: number) { return sku + rate; }\nexport const DISCOUNT_RATE = 0.1;\n',
    'src/cart/checkout.ts': 'export function settleInvoice() { return 1; }\n',
    'src/billing/ledger.ts': 'import { settleInvoice } from "@app/payments";\nexport const total = settleInvoice();\n',
    ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`src/other/unrelated-${index}.ts`, `export const value${index} = ${index};\n`])),
    ...extra,
  };
  for (const [file, content] of Object.entries(files)) await fx.repo.write(file, content);
  await fx.repo.commitAll('files');
  return fx;
}
const map = (fx: RouteFixture, layers: string[], terms: string[], extra: object = {}) => buildMap(fx.runtime, { project, layers, terms, ...extra });

describe('map', () => {
  it('ranks the file a term names by path above files that only mention it, and takes identifiers from a request before prose', async () => {
    const fx = await repo();
    try {
      const found = await map(fx, ['shortlist'], ['discount']);
      assert.equal(found.candidates[0]!.path, 'src/cart/discount.ts');
      assert.match(found.candidates[0]!.reasons[0]!, /^filename matched "discount"/);
      assert.deepEqual(rankTerms([{ title: '', content: 'Fix `applyDiscount` so the rounding is right for every customer in the cart' }]).slice(0, 1), ['applyDiscount']);
      const derived = await buildMap(fx.runtime, { project, layers: ['shortlist'], request: 'Why does `applyDiscount` return a wrong rate?' });
      assert.equal(derived.terms.pass1[0], 'applyDiscount');
    } finally {
      await fx.dispose();
    }
  });

  it('a term matches whole words and identifier parts in file content, not the middle of other words', async () => {
    const fx = await repo({
      'src/notes/list.ts': '// the EST list is shown first\nexport const shown = 1;\n',
      'src/panels/panel.ts': 'export class EstWizardPanel {}\n',
      'src/inside/inside.ts': 'export const request = destroy(nested(TestBed));\n',
    });
    try {
      const found = await map(fx, ['shortlist'], ['EST']);
      const paths = found.candidates.map((candidate) => candidate.path).filter((path) => /^src\/(notes|panels|inside)\//.test(path));
      assert.deepEqual(paths.sort(), ['src/notes/list.ts', 'src/panels/panel.ts'], found.candidates.map((candidate) => candidate.path).join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('a name harvested from a top file does not score against the file it came from', async () => {
    const fx = await repo({
      'src/billing/quote-engine.ts': 'export function priceQuote() { return 1; }\n',
      'src/legacy/compute-total.ts': '// old quote helper, unused\nexport function computeTotal() { return 0; }\n',
    });
    try {
      const found = await map(fx, PROMPT, ['quote']);
      assert.ok(found.terms.pass2.includes('computeTotal'), found.terms.pass2.join(','));
      assert.equal(found.candidates[0]!.path, 'src/billing/quote-engine.ts', found.candidates.map((candidate) => `${candidate.path}:${candidate.score}`).join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('pass 2 adds a file reachable only through a name harvested from the first pass', async () => {
    const fx = await repo();
    try {
      const once = await map(fx, ['shortlist'], ['checkout']);
      assert.ok(!once.pool.some((candidate) => candidate.path === 'src/billing/ledger.ts'));
      const twice = await map(fx, PROMPT, ['checkout']);
      assert.deepEqual(twice.layers.map((layer) => layer.name), PROMPT);
      assert.ok(twice.terms.pass2.includes('settleInvoice'), twice.terms.pass2.join(','));
      assert.ok(twice.pool.some((candidate) => candidate.path === 'src/billing/ledger.ts'), 'pass 2 ranks the file; the floor may keep it out of the list, so the pool is the evidence');
      assert.ok(twice.text.startsWith(`${MAP_LEGEND}\nRead (`));
      assert.doesNotMatch(twice.text, /\{"candidates"/, 'the map text has no JSON line');
      assert.doesNotMatch(twice.text.slice(MAP_LEGEND.length), /"terms"|"pass1"|"symbols"|"collides"|declarations/, 'debug fields stay in the ledger and the result, not in the text');
      assert.deepEqual(Object.keys(twice.entry).sort(), ['bytes', 'candidates', 'layers', 'limitations', 'terms']);
    } finally {
      await fx.dispose();
    }
  });

  it('flags a harvested name declared in two files, and spans the named files', async () => {
    const fx = await repo();
    try {
      assert.deepEqual((await map(fx, PROMPT, ['cart'])).collisions, ['applyDiscount']);
      const prompt = await map(fx, PROMPT, ['cart']);
      assert.ok(Object.values(prompt.symbols).flat().some((symbol) => symbol.collides), 'the structured symbols stay on the result');
      assert.doesNotMatch(prompt.text, /collides|symbols/);
      const seeded = await map(fx, PROMPT, ['cart'], { paths: ['src/cart/cart.service.ts', 'src/cart/discount.ts'], symbols: ['applyDiscount'] });
      assert.deepEqual(seeded.collisions, ['applyDiscount']);
      assert.doesNotMatch(seeded.text, /collides|symbols/);
      assert.ok(seeded.candidates.find((candidate) => candidate.path === 'src/cart/discount.ts')!.spans!.length > 0);
    } finally {
      await fx.dispose();
    }
  });

  it('the map text is one legend line, the rows to read as path:spans, and a limitations line when there are notes', async () => {
    const fx = await repo({ 'src/cart/discount-rules.ts': 'export const RULES = 1;\n', 'src/cart/discount-calc.ts': 'export const CALC = 1;\n\n\n\n\n\n\n\n\n\n\n\n// discount\nexport const RATE = 2;\n' });
    try {
      const found = await map(fx, ['shortlist'], ['discount']);
      const lines = found.text.split('\n');
      const header = lines.findIndex((line) => line.startsWith('Read ('));
      assert.equal(lines[header], `Read (${found.candidates.length} files, one Read call each, in one turn, at the lines listed):`);
      const expected = found.candidates.map((candidate) => candidate.spans === undefined ? candidate.path : `${candidate.path}:${candidate.spans.join(',')}`);
      assert.ok(found.candidates.some((candidate) => candidate.spans === undefined) && found.candidates.filter((candidate) => candidate.spans !== undefined).length >= 2, `the fixture has rows with and without spans: ${expected.join(' | ')}`);
      assert.deepEqual(lines.slice(header + 1, header + 1 + expected.length), expected);
      assert.match(expected.find((row) => row.startsWith('src/cart/discount.ts'))!, /^src\/cart\/discount\.ts:\d+(-\d+)?(,\d+(-\d+)?)*$/);
      assert.ok(expected.includes('src/cart/discount-rules.ts'), 'a row without spans is its bare path');
      assert.deepEqual(lines.slice(0, header), [MAP_LEGEND], 'the list follows the one legend line');
      assert.equal(MAP_LEGEND.includes('\n'), false);
      assert.equal(lines.length, header + 1 + expected.length, 'no JSON line and no notes: the list is the end');
      assert.equal(found.text.includes('{"candidates"'), false);
      const noted = await map(fx, ['shortlist'], ['discount', 'qqNoSuchWord']);
      assert.equal(noted.text.split('\n').at(-1), `limitations: ${noted.limitations.filter((note) => /^no file matches the term "qqNoSuchWord"/.test(note)).join('; ')}`);
      const empty = await map(fx, ['shortlist'], ['qqNoSuchWord']);
      assert.equal(empty.text.includes('Read ('), false, 'an empty map has no Read list');
      assert.equal(empty.text.split('\n').at(-1), 'The map found no files for this request; search the repository yourself with your own tools.');
      assert.equal(empty.text.split('\n')[0], MAP_LEGEND);
    } finally {
      await fx.dispose();
    }
  });

  it('drops a term that matches most of the project and says so', async () => {
    const fx = await repo();
    try {
      const found = await map(fx, ['shortlist'], ['export', 'CartService']);
      assert.ok(found.limitations.some((line) => /^"export" matched \d+ of \d+ files; ignored$/.test(line)), found.limitations.join('|'));
      assert.equal(found.candidates[0]!.path, 'src/cart/cart.service.ts');
    } finally {
      await fx.dispose();
    }
  });

  it('lists one row per entity: two unrelated files of one folder both appear, the files of one entity collapse to one row and the collapse is counted', async () => {
    const fx = await repo({ 'src/cart/discount.spec.ts': 'it("x", () => {});\n', 'src/cart/discount.model.ts': 'export const applyDiscount = 1;\n' });
    try {
      const found = await map(fx, ['shortlist'], ['discount', 'applyDiscount']);
      const cart = found.candidates.map((candidate) => candidate.path).filter((path) => path.startsWith('src/cart/'));
      assert.ok(cart.includes('src/cart/cart.service.ts') && cart.some((path) => path.startsWith('src/cart/discount.')), cart.join('|'));
      assert.equal(cart.filter((path) => path.startsWith('src/cart/discount.')).length, 1, 'discount.ts and discount.model.ts are one entity');
      assert.ok(found.limitations.some((note) => /more file\(s\) in entities already listed/.test(note)));
      assert.ok(found.debug.spreadDropped.length > 0);
      const seeded = await map(fx, ['shortlist'], ['discount'], { paths: ['src/cart/cart.service.ts'] });
      assert.ok(seeded.candidates.some((candidate) => candidate.path === 'src/cart/cart.service.ts'), 'a path the caller named is never folded');
      const rare = await map(fx, ['shortlist'], ['checkout', 'unrelated']);
      assert.equal(rare.candidates[0]!.path, 'src/cart/checkout.ts');
    } finally {
      await fx.dispose();
    }
  });

  it('a term that matches no file is named in the note and leaves the ranking; every one is listed', async () => {
    const fx = await repo();
    try {
      const dead = Array.from({ length: 12 }, (_, index) => `\`deadTerm${String.fromCharCode(97 + index)}Name\``).join(' ');
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist'], request: `${dead} \`settleInvoice\`` });
      assert.ok(found.terms.pass1.includes('settleInvoice') && !found.terms.pass1.some((term) => term.startsWith('deadTerm')), found.terms.pass1.join('|'));
      const note = found.limitations.find((text) => text.startsWith('no file matches'))!;
      for (let index = 0; index < 12; index += 1) assert.ok(note.includes(`"deadTerm${String.fromCharCode(97 + index)}Name"`), `dead term ${index} is missing from: ${note}`);
      assert.ok(found.candidates.some((candidate) => candidate.path === 'src/cart/checkout.ts'));
    } finally {
      await fx.dispose();
    }
  });

  it('never lists a test file: a spec named after the term moves its row to the source file of the same stem in its folder', async () => {
    const fx = await repo({ 'src/cart/discount.test.ts': 'import { applyDiscount } from "./discount";\n', 'tests/discount.test.ts': 'import { applyDiscount } from "../src/cart/discount";\n', 'tests/unrelated.test.ts': 'it("works", () => {});\n' });
    try {
      const paths = (await map(fx, ['shortlist'], ['discount'])).candidates.map((candidate) => candidate.path);
      assert.ok(paths.includes('src/cart/discount.ts'), paths.join(','));
      assert.ok(!paths.some((path) => path.startsWith('tests/') || path.endsWith('.test.ts')), paths.join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('debug names the fold, the spread losses and the list losses (floor and top rows), and none of them reach the printed map', async () => {
    const wideCount = 12;
    const fx = await repo({ 'src/cart/discount.spec.ts': 'it("x", () => {});\n', ...Object.fromEntries(Array.from({ length: wideCount }, (_, index) => [`src/wide/w.a${index}.ts`, 'export const sharedword = 1;\n'])) });
    try {
      const found = await map(fx, PROMPT, ['discount', 'sharedword']);
      const wide = (path: string): boolean => path.startsWith('src/wide/');
      const inPool = (path: string): boolean => found.pool.some((row) => row.path === path);
      assert.equal(found.debug.folded['src/cart/discount.spec.ts'], 'src/cart/discount.ts');
      assert.ok(found.debug.spreadDropped.every(inPool));
      const survivors = found.pool.filter((row) => wide(row.path) && !found.debug.spreadDropped.includes(row.path));
      assert.equal(survivors.length, 1, 'the wide files are one entity: the spread keeps one row and reports the other ones as dropped');
      assert.equal(found.debug.spreadDropped.filter(wide).length, wideCount - 1);
      assert.ok(found.debug.listDropped.every((path) => inPool(path) && !found.candidates.some((row) => row.path === path)), 'a list loss is a pool row that is not listed');
      assert.ok(found.debug.listDropped.includes(survivors[0]!.path), 'the one wide file left scores far below the top row and is cut by the floor');
      assert.ok(!found.candidates.some((row) => wide(row.path) || row.path.endsWith('.spec.ts')));
      assert.equal(found.text.includes('listDropped') || found.text.includes('spreadDropped'), false);
      assert.deepEqual(found.text, (await map(fx, PROMPT, ['discount', 'sharedword'])).text, 'the printed map is the same on a second run');
    } finally {
      await fx.dispose();
    }
  });

  it('folds or drops companion rows whether or not the request names their kind', async () => {
    const fx = await repo({ 'tests/discount.test.ts': 'import { applyDiscount } from "../src/cart/discount";\n', 'src/settings/discount.config.ts': 'export default { rate: 1 };\n' });
    try {
      const listed = async (request: string): Promise<string[]> => (await buildMap(fx.runtime, { project, layers: ['shortlist'], terms: ['discount'], request })).candidates.map((candidate) => candidate.path);
      assert.deepEqual((await listed('Why is the discount wrong?')).filter((path) => !path.endsWith('cart.service.ts')), ['src/cart/discount.ts']);
      assert.ok(!(await listed('Which tests cover the discount?')).includes('tests/discount.test.ts'), 'a request naming tests still folds them');
      assert.ok(!(await listed('Where is the discount config read?')).includes('src/settings/discount.config.ts'), 'a request naming config still folds it');
      const seeded = await buildMap(fx.runtime, { project, layers: ['shortlist'], terms: ['discount'], request: 'Which tests cover the discount?', paths: ['tests/discount.test.ts'] });
      assert.ok(seeded.candidates.some((candidate) => candidate.path === 'tests/discount.test.ts'), 'a seed path stays unfolded');
    } finally {
      await fx.dispose();
    }
  });

  it('renders only the limitations the model can act on; the ledger entry keeps all of them', async () => {
    const fx = await repo({ 'src/cart/discount.spec.ts': 'it("x", () => {});\n', 'src/cart/discount.model.ts': 'export const applyDiscount = 1;\n', 'src/assets/i18n.json': '{ "label": "ZebraCrossing" }\n' });
    try {
      const found = await map(fx, ['shortlist', 'retrieve'], ['discount', 'export', 'ZebraCrossing', 'qqNoSuchWord']);
      const line = found.text.split('\n').find((row) => row.startsWith('limitations: '))!;
      assert.ok(found.limitations.some((note) => /more file\(s\) in entities already listed/.test(note)));
      assert.ok(found.limitations.some((note) => /^search index built now, \d+ ms$/.test(note)));
      const kindOf = (note: string): string => /^"[^"]+" matched \d+ of \d+ files; ignored$/.test(note) ? 'ignored' : /^no file matches the term "qqNoSuchWord"/.test(note) ? 'no match' : /^"ZebraCrossing" is in no code file, only in src\/assets\/i18n\.json$/.test(note) ? 'outside code' : `internal: ${note}`;
      const actionable = found.limitations.filter((note) => !kindOf(note).startsWith('internal'));
      assert.deepEqual(new Set(actionable.map(kindOf)), new Set(['ignored', 'no match', 'outside code']));
      assert.equal(actionable.length, 3, 'each actionable note once');
      assert.equal(line, `limitations: ${actionable.join('; ')}`, 'exactly the notes about request words are shown: no entity or index note');
      assert.deepEqual(found.entry['limitations'], found.limitations);
    } finally {
      await fx.dispose();
    }
  });

  it('a request word does not match a file whose name only starts like it', async () => {
    const fx = await repo({ 'src/ui/user-facade.ts': 'export const mock = 1;\n', 'src/ui/face-list.ts': 'export const list = 1;\n' });
    try {
      const found = await map(fx, ['shortlist'], ['faces', 'facing']);
      assert.ok(found.pool.some((row) => row.path === 'src/ui/face-list.ts'), 'the word still finds its own forms');
      assert.ok(!found.pool.some((row) => row.path === 'src/ui/user-facade.ts'), 'faces and facing do not list a facade file');
    } finally {
      await fx.dispose();
    }
  });

  it('refuses an unknown layer', async () => {
    const fx = await repo();
    try {
      await assert.rejects(map(fx, ['shortlist', 'index.find'], ['cart']), (error: Error & { code?: string }) => error.code === 'search-layer-unknown' && /index\.find/.test(error.message));
    } finally {
      await fx.dispose();
    }
  });
});

describe('map --request', () => {
  it('derives the terms from free text', async () => {
    const fx = await repo();
    try {
      const out = await mapCommand.run(fx.runtime, parseArgs('map', ['--request', 'Why is the discount wrong?'], MAP_OPTIONS));
      assert.ok((out.data as { terms: { pass1: string[] } }).terms.pass1.includes('discount'));
      assert.match(out.text, /discount\.ts/);
    } finally {
      await fx.dispose();
    }
  });
});

describe('map term extraction', () => {
  it('a quoted word loses the punctuation that follows it and does not take a second slot', () => {
    const terms = rankTerms([{ title: '', content: 'The badge reads “Draft.” then “Final,” and later “Draft,” again; the cell shows “Pending (late)”.' }]);
    assert.deepEqual(terms.filter((term) => /^Draft/.test(term)), ['Draft']);
    assert.ok(terms.includes('Final'), terms.join('|'));
    assert.ok(terms.every((term) => !/[.,;:*]$/.test(term)), terms.join('|'));
    assert.ok(terms.includes('Pending late'), terms.join('|'));
  });

  it('a single-quoted label with trailing markup is a phrase; an apostrophe is not a quote', () => {
    const terms = rankTerms([{ title: '', content: "The field 'Unit Price*' and 'Unit Price\\*' are required. The user's cart and the team's plan stay." }]);
    assert.deepEqual(terms.filter((term) => /^Unit /.test(term)), ['Unit Price']);
    assert.ok(!terms.some((term) => /s cart and the team/.test(term)), terms.join('|'));
  });

  it('a straight opener and a curly closer do not pair into a phrase; like pairs with like', () => {
    const terms = rankTerms([{ title: '', content: 'The label "unit price” is shown, and the cell reads “late fee” next to `due date`.' }]);
    assert.ok(!terms.includes('unit price'), terms.join('|'));
    assert.ok(terms.includes('late fee') && terms.includes('due date'), terms.join('|'));
  });

  it('adjacent capitalised words are a phrase unless the first only starts the sentence', () => {
    const terms = rankTerms([{ title: '', content: 'Open the Order Summary page. The Cart is empty. Then Order Summary opens.' }]);
    assert.ok(terms.includes('Order Summary'), terms.join('|'));
    assert.ok(!terms.some((term) => /^The /.test(term)), terms.join('|'));
  });

  it('lists source files only: a spec, a mock and a config file that name the term outrank nothing and are never listed', async () => {
    const fx = await repo({
      'src/loyalty/loyalty.service.ts': 'export const earnPoints = 1;\n',
      'src/loyalty/loyalty.service.spec.ts': 'import { earnPoints } from "./loyalty.service";\nit("loyalty", () => earnPoints);\n',
      'src/loyalty/loyalty.mock.ts': 'export const loyaltyMock = { earnPoints: 1 };\n',
      'src/loyalty/__mocks__/loyalty-data.ts': 'export const loyaltyData = 1;\n',
      'loyalty.config.ts': 'export default { loyalty: true };\n',
    });
    try {
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist'], request: 'Change how `earnPoints` awards loyalty points' });
      const listed = found.pool.map((candidate) => candidate.path);
      assert.deepEqual(listed.filter((file) => /loyalty/.test(file)), ['src/loyalty/loyalty.service.ts'], listed.join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('lists only the rows near the top score: one file that stands out alone is the whole list, and the omissions are recorded in the debug list', async () => {
    const fx = await repo({
      'src/alpha/beta.ts': 'export const marker = 1;\n',
      ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`src/mention${index}/note.ts`, `// alpha ${index}\nexport const v${index} = ${index};\n`])),
    });
    try {
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist'], terms: ['alpha', 'beta'] });
      assert.deepEqual(found.candidates.map((candidate) => candidate.path), ['src/alpha/beta.ts'], found.candidates.map((candidate) => `${candidate.path}:${candidate.score}`).join(','));
      assert.ok(found.pool.length > 1);
      assert.deepEqual(found.debug.listDropped.sort(), found.pool.map((candidate) => candidate.path).filter((path) => path !== 'src/alpha/beta.ts' && !found.debug.spreadDropped.includes(path)).sort());
      assert.ok(found.debug.listDropped.length > 0);
    } finally {
      await fx.dispose();
    }
  });

  it('lists at most 20 rows, the best ones, and says how many were left out', async () => {
    const fx = await repo(Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`src/gears/sprocket-${String(index).padStart(2, '0')}.ts`, `export const gear${index} = ${index};\n`])));
    try {
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist'], terms: ['sprocket'] });
      assert.equal(found.pool.filter((candidate) => candidate.path.startsWith('src/gears/')).length, 25);
      assert.equal(found.candidates.length, 20, found.candidates.map((candidate) => candidate.path).join(','));
      assert.deepEqual(found.candidates.map((candidate) => candidate.path), found.pool.slice(0, TOP_ROWS).map((candidate) => candidate.path));
      assert.ok(found.candidates.every((candidate) => candidate.score >= LIST_FLOOR * found.candidates[0]!.score), 'every listed row is above the floor');
      assert.deepEqual(found.debug.listDropped, found.pool.slice(TOP_ROWS).map((candidate) => candidate.path), 'the rows past TOP_ROWS are the debug list losses');
    } finally {
      await fx.dispose();
    }
  });

  it('a request whose terms match nothing names them once, in the text and in the ledger', async () => {
    const fx = await repo();
    try {
      const found = await buildMap(fx.runtime, { project, layers: PROMPT, request: 'Rework `quuxHandler` and `zorkFrob` for the frobnicate flurble' });
      assert.equal(found.candidates.length, 0);
      assert.equal(found.text.match(/no file matches/g)?.length, 1, found.text);
      assert.equal(found.limitations.filter((note) => /no file matches/.test(note)).length, 1, found.limitations.join('|'));
    } finally {
      await fx.dispose();
    }
  });

  it('a phrase finds files and folders by its hyphenated and joined spellings, and is not dead for lacking its exact spelling', async () => {
    const fx = await repo({
      'src/unit-price/form.ts': 'export const form = 1;\n',
      'src/shared/TotalAmount.ts': 'export const t = 1;\n',
    });
    try {
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist'], request: "Fix 'Unit Price*' and the “Total Amount” field." });
      const paths = found.candidates.map((candidate) => candidate.path);
      assert.ok(paths.includes('src/unit-price/form.ts'), paths.join(','));
      assert.ok(paths.includes('src/shared/TotalAmount.ts'), paths.join(','));
      assert.deepEqual(found.terms.pass1.slice(0, 2).sort(), ['Total Amount', 'Unit Price']);
      assert.ok(!found.limitations.some((note) => /no file matches.*"(Unit Price|Total Amount)"/.test(note)), found.limitations.join('|'));
    } finally {
      await fx.dispose();
    }
  });

  it('a parenthesised fragment of one or two characters inside a quoted label leaves no junk term', () => {
    const terms = rankTerms([{ title: '', content: 'The tag reads “AI (overridden)” and the short form is “ai(o)” in the table.' }]);
    assert.ok(terms.includes('AI overridden'), terms.join('|'));
    assert.ok(!terms.some((term) => /^ai o$/i.test(term)), terms.join('|'));
  });

  it('an all-caps token of three to six letters is an identifier, and a function word in capitals is not', () => {
    const request = 'Rename ORD in `settleInvoice`, `apply_discount` and `cart/total`. It MUST NOT break THE flow AND SHOULD stay.';
    const terms = rankTerms([{ title: '', content: request }]);
    assert.ok(terms.includes('ORD'), terms.join('|'));
    assert.ok(!terms.some((term) => /^(?:MUST|NOT|THE|AND|SHOULD)$/.test(term)), terms.join('|'));
  });

  it('plain words enter the search when fewer than 3 terms are live, however many identifier-shaped tokens the request carries', async () => {
    // Identifier-shaped tokens that match nothing used to close the gate on the plain word that names the path.
    const fx = await repo({ 'src/refund/dialog.ts': 'export const dialog = 1;\n', 'src/zork/index.ts': "export const key = 'x-zork';\n" });
    try {
      const keys = ['aa.bb_cc', 'aa.bb_dd', 'aa.bb_ee', 'aa.bb_ff', 'aa.bb_gg', 'aa.bb_hh', 'aa.bb_ii', 'aa.bb_jj', 'aa.bb_kk', 'aa.bb_ll'].map((key) => `\`${key}\``).join(', ');
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist'], request: `Rework \`x-zork\`, \`quuxHandler\` and the keys ${keys} for the refund dialog.` });
      assert.ok(found.terms.pass1.includes('refund'), found.terms.pass1.join('|'));
      assert.ok(found.candidates.some((candidate) => candidate.path === 'src/refund/dialog.ts'), found.candidates.map((candidate) => candidate.path).join(','));
      assert.ok(found.candidates.some((candidate) => candidate.path === 'src/zork/index.ts'), found.candidates.map((candidate) => candidate.path).join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('a plain word that matches nothing is not reported as a missing term, and a dead identifier still is', async () => {
    const fx = await repo({ 'src/refund/dialog.ts': 'export const dialog = 1;\n' });
    try {
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist'], request: 'Rework `quuxHandler` for the refund frobnicate dialog.' });
      assert.ok(found.terms.pass1.includes('refund'), found.terms.pass1.join('|'));
      assert.ok(found.limitations.some((note) => /no file matches.*"quuxHandler"/.test(note)), found.limitations.join('|'));
      assert.ok(!found.limitations.some((note) => /frobnicate/.test(note)), found.limitations.join('|'));
    } finally {
      await fx.dispose();
    }
  });

  it('plain words stay out of the search once 3 terms are live', async () => {
    const fx = await repo({ 'src/refund/dialog.ts': 'export const dialog = 1;\n' });
    try {
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist'], request: 'Rework `settleInvoice`, `applyDiscount` and `DISCOUNT_RATE` for the refund dialog.' });
      assert.ok(!found.terms.pass1.includes('refund'), found.terms.pass1.join('|'));
      assert.ok(!found.candidates.some((candidate) => candidate.path === 'src/refund/dialog.ts'), found.candidates.map((candidate) => candidate.path).join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('plain words are grepped only when fewer than 3 ranked terms are live', async () => {
    const fx = await repo({ 'src/refund/dialog.ts': 'export const dialog = 1;\n' });
    try {
      const grepped: string[] = [];
      const runtime = { ...fx.runtime, runner: { run: (request: Parameters<typeof fx.runtime.runner.run>[0]) => { const at = request.argv.indexOf('-e'); if (request.argv.includes('grep') && at >= 0 && request.argv.at(-1) === '--') grepped.push(request.argv[at + 1]!); return fx.runtime.runner.run(request); } } };
      const closed = await buildMap(runtime, { project, layers: ['shortlist'], request: 'Rework `settleInvoice`, `applyDiscount` and `DISCOUNT_RATE` for the refund dialog.' });
      assert.deepEqual([...grepped].sort(), ['DISCOUNT_RATE', 'applyDiscount', 'settleInvoice'], 'three live ranked terms: the plain words are not grepped');
      assert.ok(!closed.terms.pass1.includes('refund'), closed.terms.pass1.join('|'));
      grepped.length = 0;
      const open = await buildMap(runtime, { project, layers: ['shortlist'], request: 'Rework `settleInvoice` and `applyDiscount` for the refund dialog.' });
      assert.ok(grepped.includes('refund') && grepped.includes('dialog'), grepped.join('|'));
      assert.ok(open.candidates.some((candidate) => candidate.path === 'src/refund/dialog.ts'), open.candidates.map((candidate) => candidate.path).join(','));
      grepped.length = 0;
      await buildMap(runtime, { project, layers: ['shortlist'], terms: ['settleInvoice', 'applyDiscount', 'settleInvoice'] });
      assert.deepEqual([...grepped].sort(), ['applyDiscount', 'settleInvoice'], 'a term repeated in the input is grepped once');
    } finally {
      await fx.dispose();
    }
  });

  it('a phrase and a single word find a folder spelled with another inflection', async () => {
    const fx = await repo({ 'src/upload-complete/handler.ts': 'export const h = 1;\n', 'src/indicator/badge.ts': 'export const b = 1;\n' });
    try {
      const phrase = await buildMap(fx.runtime, { project, layers: ['shortlist'], request: 'Show the Upload Completed toast; see `settleInvoice`, `apply_discount`, `cart/total`.' });
      assert.ok(phrase.candidates.some((candidate) => candidate.path === 'src/upload-complete/handler.ts'), phrase.candidates.map((candidate) => candidate.path).join(','));
      assert.ok(!phrase.limitations.some((note) => /no file matches.*"Upload Completed"/.test(note)), phrase.limitations.join('|'));
      const word = await map(fx, ['shortlist'], ['indicators']);
      assert.ok(word.candidates.some((candidate) => candidate.path === 'src/indicator/badge.ts'), word.candidates.map((candidate) => candidate.path).join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('an inflected form is tried only when the exact spelling hits no path', async () => {
    const fx = await repo({ 'src/indicators/badge.ts': 'export const b = 1;\n', 'src/indicator/other.ts': 'export const o = 1;\n' });
    try {
      const found = await map(fx, ['shortlist'], ['indicators']);
      const paths = found.candidates.map((candidate) => candidate.path);
      assert.ok(paths.includes('src/indicators/badge.ts'), paths.join(','));
      assert.ok(!paths.includes('src/indicator/other.ts'), paths.join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('a ticket prefix whose number was left out is not a term; a numbered one never was, and a hyphenated all-caps name stays', () => {
    const terms = rankTerms([{ title: '', content: 'ORD-INV- silent saving of `FormBackup`; see ORD-INV-7 and the X-API-KEY header.' }]);
    assert.ok(!terms.some((term) => /^ORD-INV/.test(term)), terms.join('|'));
    assert.ok(terms.includes('FormBackup') && terms.includes('X-API-KEY'), terms.join('|'));
  });
});

describe('map retrieve layer', () => {
  const RETRIEVE = ['shortlist', 'retrieve'];

  it('reaches a folder through the catalog label its code quotes, says why, and counts the retrieved folders in the ledger entry', async () => {
    const fx = await repo({
      'src/locales/en.json': JSON.stringify({ orders: { status: { badge: 'Shipment status' } } }),
      'src/screens/zq7/panel.ts': "export const badgeKey = 'orders.status.badge';\n",
      'src/notes/outbound.ts': '// Shipment rules live elsewhere\nexport const outbound = 1;\n',
    });
    try {
      const found = await buildMap(fx.runtime, { project, layers: RETRIEVE, request: 'The "Shipment" badge shows the wrong state; see `settleInvoice` and `applyDiscount`.' });
      const panel = found.pool.find((candidate) => candidate.path === 'src/screens/zq7/panel.ts');
      assert.ok(panel !== undefined, found.pool.map((candidate) => candidate.path).join(','));
      assert.match(panel.reasons.join('|'), /retrieved: label "Shipment status"/);
      assert.ok(found.limitations.some((note) => /^search index built now, \d+ ms$/.test(note)), found.limitations.join('|'));
      assert.ok(typeof found.entry['retrieved'] === 'number' && found.entry['retrieved'] > 0, JSON.stringify(found.entry));
    } finally {
      await fx.dispose();
    }
  });

  it('a module\'s words alone retrieve nothing: a folder under the matched module needs a hit of its own', async () => {
    const fx = await repo({
      'src/billing/core.ts': 'export const core = 1;\n',
      'src/billing/rates.ts': 'export const rates = 1;\n',
      'src/billing/totals.ts': 'export const totals = 1;\n',
      'src/billing/export/pdf.ts': 'export const pdf = 1;\n',
      'src/billing/import/csv.ts': 'export const csv = 1;\n',
    });
    try {
      const found = await buildMap(fx.runtime, { project, layers: RETRIEVE, terms: ['billing', 'pdf'] });
      const retrieved = found.pool.filter((candidate) => candidate.reasons.some((reason) => reason.startsWith('retrieved:'))).map((candidate) => candidate.path);
      assert.ok(retrieved.includes('src/billing/export/pdf.ts'), retrieved.join(','));
      assert.ok(!retrieved.includes('src/billing/import/csv.ts'), retrieved.join(','));
      assert.ok(found.pool.some((candidate) => candidate.path === 'src/billing/import/csv.ts'), 'the shortlist still lists it by its directory');
    } finally {
      await fx.dispose();
    }
  });
});

describe('map neighbours', () => {
  it('a folder with a hit of its own that imports a top row is lifted above an equal folder nothing ties to the request', async () => {
    const fx = await repo({
      'src/lens/prism/index.ts': 'export const refract = 1;\n',
      'src/lens/viewer/index.ts': "import { refract } from '../prism/index';\nexport const view = refract;\n",
      'src/lens/gallery/index.ts': 'export const gallery = 1;\n',
    });
    try {
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist', 'retrieve'], terms: ['prism', 'viewer', 'gallery'] });
      const row = (name: string) => found.pool.find((candidate) => candidate.path === `src/lens/${name}/index.ts`)!;
      assert.match(row('viewer').reasons.join('|'), /neighbour of src\/lens\/prism/);
      assert.ok(!row('gallery').reasons.join('|').includes('neighbour of'), row('gallery').reasons.join('|'));
      assert.ok(row('viewer').score > row('gallery').score, `${row('viewer').score} ${row('gallery').score}`);
    } finally {
      await fx.dispose();
    }
  });
});

describe('map in-pool ranking', () => {
  it('a file behind two different request terms ranks above every file behind one, whatever the one scored', async () => {
    const fx = await repo({
      'src/rock/solo.ts': 'export const s = "quartzite gabbro";\n',
      'src/basalt/a.ts': 'export const a = 1;\n',
      'src/basalt/b.ts': 'export const b = 1;\n',
      'src/basalt/c.ts': 'export const c = 1;\n',
      'src/misc/basalt.ts': 'export const m = 1;\n',
    });
    try {
      const found = await map(fx, ['shortlist'], ['quartzite', 'gabbro', 'basalt']);
      const paths = found.pool.map((candidate) => candidate.path);
      assert.equal(paths[0], 'src/rock/solo.ts', paths.join(','));
      const score = (path: string) => found.pool.find((candidate) => candidate.path === path)!.score;
      assert.ok(score('src/misc/basalt.ts') > 0 && score('src/rock/solo.ts') > score('src/misc/basalt.ts'));
      assert.deepEqual(paths.slice(1).sort(), ['src/basalt/a.ts', 'src/basalt/b.ts', 'src/basalt/c.ts', 'src/misc/basalt.ts']);
    } finally {
      await fx.dispose();
    }
  });

  it('of two rows with the same score the one whose own file name carries another request word ranks first, whatever the path order', async () => {
    const fx = await repo({
      'src/basalt/aaa.ts': 'export const a = 1;\n',
      'src/basalt/zzz-export.ts': 'export const z = 1;\n',
    });
    try {
      const found = await map(fx, ['shortlist'], ['basalt', 'export']);
      const score = (path: string) => found.pool.find((candidate) => candidate.path === path)?.score;
      assert.equal(score('src/basalt/zzz-export.ts'), score('src/basalt/aaa.ts'), 'the two rows tie');
      const paths = found.pool.map((candidate) => candidate.path);
      assert.ok(paths.indexOf('src/basalt/zzz-export.ts') < paths.indexOf('src/basalt/aaa.ts'), paths.join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('a file whose folder and name both match a term ranks at or above a file elsewhere whose name alone matches', async () => {
    const fx = await repo({ 'src/amber/amber-form.ts': 'export const f = 1;\n', 'src/zeta/amber-helper.ts': 'export const h = 1;\n' });
    try {
      const { pool } = await map(fx, ['shortlist'], ['amber']);
      const score = (path: string) => pool.find((candidate) => candidate.path === path)?.score;
      assert.ok(score('src/zeta/amber-helper.ts') !== undefined, pool.map((candidate) => candidate.path).join(','));
      assert.ok(score('src/amber/amber-form.ts')! >= score('src/zeta/amber-helper.ts')!, `${score('src/amber/amber-form.ts')} < ${score('src/zeta/amber-helper.ts')}`);
    } finally {
      await fx.dispose();
    }
  });

  it('with one request term every row stays behind it and the scores are untouched', async () => {
    const fx = await repo();
    try {
      const found = await map(fx, ['shortlist'], ['discount']);
      assert.equal(found.pool[0]!.path, 'src/cart/discount.ts');
      assert.ok(found.pool[0]!.score > 5, `${found.pool[0]!.score}`);
    } finally {
      await fx.dispose();
    }
  });
});

describe('map exclusion', () => {
  it('a folder whose retrieved file is excluded lists its sibling', async () => {
    const fx = await repo({
      'src/locales/en.json': JSON.stringify({ orders: { status: { badge: 'Shipment status' } } }),
      'src/notes/outbound.ts': '// Shipment rules live elsewhere\nexport const outbound = 1;\n',
      'src/screens/zq7/aaa.ts': 'export const first = 1;\n',
      'src/screens/zq7/panel.ts': "export const badgeKey = 'orders.status.badge';\n",
    });
    try {
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist', 'retrieve'], request: 'The "Shipment" text is wrong', exclude: ['src/screens/zq7/aaa.ts'] });
      const paths = found.pool.map((candidate) => candidate.path);
      assert.ok(paths.includes('src/screens/zq7/panel.ts') && !paths.includes('src/screens/zq7/aaa.ts'), paths.join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('a row folded onto an excluded source file takes the next source file of the folder', async () => {
    const fx = await repo({ 'src/billing/zorbit.test.ts': 'it("x", () => {});\n', 'src/billing/zorbit.ts': 'export const z = 1;\n' });
    try {
      const found = await map(fx, ['shortlist'], ['zorbit'], { exclude: ['src/billing/zorbit.ts'] });
      assert.equal(found.debug.folded['src/billing/zorbit.test.ts'], 'src/billing/ledger.ts');
      assert.deepEqual(found.candidates.map((candidate) => candidate.path), ['src/billing/ledger.ts']);
    } finally {
      await fx.dispose();
    }
  });

  it('a term found only in an excluded file is reported as matching no file, not as living in a non-code file', async () => {
    const fx = await repo({ 'src/engine/core.ts': 'export const orbitaPart = 1;\n' });
    try {
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist'], request: 'Check `orbitaPart` and `settleInvoice`', exclude: ['src/engine/core.ts'] });
      assert.match(found.limitations.join('|'), /no file matches the term "orbitaPart"/);
      assert.doesNotMatch(found.limitations.join('|'), /in no code file/);
      assert.ok(found.terms.pass1.includes('settleInvoice') && !found.terms.pass1.includes('orbitaPart'), found.terms.pass1.join(','));
    } finally {
      await fx.dispose();
    }
  });

  it('terms found only in excluded files do not count as live: the prose retry runs and the request words find a file', async () => {
    const names = Array.from({ length: 26 }, (_, index) => `orbit${String.fromCharCode(97 + index)}Part`);
    const fx = await repo({
      'src/engine/core.ts': `${names.map((name) => `export const ${name} = 1;`).join('\n')}\n`,
      'src/billing/settlement.ts': 'export const rounding = 1;\n',
    });
    try {
      const request = `Settlement is wrong; changed ${names.map((name) => `\`${name}\``).join(' ')}`;
      const found = await buildMap(fx.runtime, { project, layers: ['shortlist'], request, exclude: ['src/engine/core.ts'] });
      assert.deepEqual(found.candidates.map((candidate) => candidate.path), ['src/billing/settlement.ts'], found.limitations.join('|'));
    } finally {
      await fx.dispose();
    }
  });
});
