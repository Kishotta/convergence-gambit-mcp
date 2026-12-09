/**
 * In-memory fake LegendKeeper client.
 *
 * Answers when no LK_API_KEY is configured (local dev). Seeded with a
 * miniature slice of The Convergence Gambit in the real v3 shapes, and
 * deliberately exercising every layer of the visibility model: a hidden
 * element (Plots) with a non-hidden child, a hidden tab, a secret block,
 * a hidden sidebar property, and visible text that mentions a hidden
 * element (the charter's "one accepted leak"). Sigil's map and the campaign
 * timeline cover the same ground for pins and events: hidden ones, visible
 * ones linking to hidden articles, and a hidden map folder. Templates
 * (some nested, carrying tags real articles use) check that skeletons stay
 * out of the wiki's tree and tag counts. The Magic Item templates mirror the
 * live ones for create_magic_item: an unreadable Tags block without an id,
 * an empty image slot, then a placeholder paragraph and a placeholder secret.
 * The 5.5e branch and its Spell, Background and Species templates mirror the
 * live ones for the player-option tools, down to the infobox, the layouts of
 * titled text fields, the "Ability SCores" typo and the stray "Human" tag.
 *
 * The write methods change this in-memory copy only.
 */

import { TEMPLATES_ROOT_ID } from "./types";
import type {
    Block,
    BlockPlacement,
    DocumentBlocks,
    DocumentChanges,
    DocumentCreate,
    ImageContentType,
    LegendKeeperClient,
    LKDocument,
    MapFeature,
    PropertyBlock,
    PropertyCreate,
    PropertyHost,
    PropertyUpdate,
    Resource,
    ResourceChanges,
    ResourceListItem,
    ResourceMove,
    Run,
    SearchResult,
    TimelineEvent,
    TimelineLane,
} from "./types";

interface SeedTab {
    name: string;
    isHidden?: boolean;
    blocks?: Block[];
    /** Makes this a map tab. */
    features?: MapFeature[];
    /** Makes this a timeline tab. */
    timeline?: { lanes: TimelineLane[]; events: TimelineEvent[] };
}

interface SeedResource {
    id: string;
    name: string;
    parentId?: string;
    tags?: string[];
    aliases?: string[];
    isHidden?: boolean;
    properties?: PropertyBlock[];
    tabs: SeedTab[];
}

interface Row {
    resource: Resource;
    blocks: Map<string, DocumentBlocks>;
    features: Map<string, MapFeature[]>;
    timelines: Map<string, { lanes: TimelineLane[]; events: TimelineEvent[] }>;
}

const STAMP = "2026-10-01T00:00:00Z";
const ASSET_HOST = "https://assets.fake/";

const t = (text: string): Run => ({ text });
const mention = (resourceId: string, text: string): Run => ({
    mention: { resourceId, text },
});
const p = (...content: Run[]): Block => ({ kind: "paragraph", content });
const h = (level: number, text: string): Block => ({
    kind: "heading",
    level,
    content: [t(text)],
});
const secret = (...children: Block[]): Block => ({ kind: "secret", children });
/** As the API returns one from a page written before block ids existed. */
const unreadable = (): Block => ({ kind: "unsupported" }) as Block;
const itemTemplate = (id: string, name: string, tags: string[], parentId: string): SeedResource => ({
    id,
    name,
    parentId,
    tags,
    isHidden: true,
    tabs: [
        {
            name: "Main",
            blocks: [
                unreadable(),
                { kind: "image", url: "", title: "Image", isTitleHidden: true, layout: "wrapRight", width: 50 },
                p(t("Description")),
                secret(p(t("Secret"))),
                p(),
            ],
        },
    ],
});

/** A titled text field holding one paragraph, as the 5.5e templates lay out their stats. */
const field = (title: string, text = ""): Block => ({
    kind: "textField",
    title,
    isTitleHidden: false,
    children: [p(...(text ? [t(text)] : []))],
});
const columns = (...cols: Block[][]): Block => ({
    kind: "layout",
    children: cols.map((children) => ({ kind: "layoutColumn", width: 100 / cols.length, children })),
});
const emptyImage = (): Block => ({ kind: "image", url: "", title: "Image", isTitleHidden: true });

/** The 5.5e rules branch and its three templates, shaped like the live ones. */
const PLAYER_OPTIONS: SeedResource[] = [
    { id: "rules001", name: "5.5e", tabs: [] },
    { id: "spells01", name: "Spells", parentId: "rules001", tabs: [] },
    {
        id: "spell001",
        name: "Augury",
        parentId: "spells01",
        tags: ["Spell", "Verbal", "Somatic", "Material", "Divination", "Cleric", "Ritual"],
        tabs: [{ name: "Main", blocks: [p(t("You receive an omen."))] }],
    },
    { id: "classes1", name: "Classes", parentId: "rules001", tabs: [] },
    {
        id: "class001",
        name: "Cleric",
        parentId: "classes1",
        tags: ["Class", "Cleric", "WotC", "Spellcaster", "Full Caster"],
        tabs: [{ name: "Main", blocks: [p(t("Clerics draw power from the gods."))] }],
    },
    { id: "feats001", name: "Feats", parentId: "rules001", tabs: [] },
    {
        id: "feat0001",
        name: "Scion of the Outer Planes",
        parentId: "feats001",
        tabs: [{ name: "Main", blocks: [p(t("Your connection to an Outer Plane infuses you."))] }],
    },
    { id: "backgr01", name: "Backgrounds", parentId: "rules001", tabs: [] },
    { id: "specie01", name: "Species", parentId: "rules001", tabs: [] },
    {
        id: "tplspell",
        name: "Spell",
        parentId: TEMPLATES_ROOT_ID,
        tags: ["Spell", "Verbal", "Somatic", "Material"],
        tabs: [
            {
                name: "Main",
                blocks: [
                    {
                        kind: "infobox",
                        layout: "wrapRight",
                        width: 40,
                        rows: ["Level", "Damage/Effect", "Casting Time", "Duration", "Range/Area", "Attack/Save"].map(
                            (title, i) => ({ ...field(title), id: `sprow${i}`, rank: String.fromCharCode(83 + i) }),
                        ) as PropertyBlock[],
                    },
                    unreadable(),
                    p(t("Description")),
                    field("At Higher Levels", "Description"),
                    p(),
                ],
            },
        ],
    },
    {
        id: "tplbackg",
        name: "Background",
        parentId: TEMPLATES_ROOT_ID,
        tags: ["Background", "WotC"],
        tabs: [
            {
                name: "Main",
                blocks: [
                    emptyImage(),
                    p(t("Description")),
                    // The live template's typo, kept: fields are matched by title regardless of case.
                    columns([field("Ability SCores"), field("Skill Proficiencies")], [field("Feat"), field("Tool Proficiency")]),
                    {
                        kind: "textField",
                        title: "Equipment",
                        isTitleHidden: false,
                        children: [{ kind: "bulletList", children: [{ kind: "listItem", children: [p()] }] }],
                    },
                    p(),
                ],
            },
        ],
    },
    {
        id: "tplspecs",
        name: "Species",
        parentId: TEMPLATES_ROOT_ID,
        tags: ["Species", "Human", "WotC", "Humanoid"],
        tabs: [
            {
                name: "Main",
                blocks: [
                    p(t("Description")),
                    emptyImage(),
                    columns([field("Type", "Humanoid")], [field("Size", "Small or Medium")], [field("Speed", "30 feet")]),
                    p(),
                    h(2, "Trait"),
                    p(t("Description")),
                    p(),
                    h(2, "Trait"),
                    p(t("Description")),
                ],
            },
        ],
    },
];

const pin = (id: string, name: string, extra: Partial<MapFeature> = {}): MapFeature => ({
    id,
    name,
    type: "pin",
    pos: [0, 0],
    rank: id,
    ...extra,
});
const sessionDate = (day: number) => ({
    year: 1491,
    month: 1,
    monthName: "Hammer",
    day,
    hour: 0,
    minute: 0,
    era: { id: "dr", name: "Dale Reckoning", abbr: "DR" },
});
const event = (id: string, day: number, name: string, extra: Partial<TimelineEvent> = {}): TimelineEvent => ({
    id,
    laneId: "lane0001",
    type: "event",
    start: day * 1440,
    startDate: sessionDate(day),
    formattedStart: `${day} Hammer 1491 DR`,
    name,
    ...extra,
});

const SEED: SeedResource[] = [
    {
        id: "sigil001",
        name: "Sigil",
        tags: ["geography"],
        aliases: ["the Cage", "City of Doors"],
        tabs: [
            {
                name: "Overview",
                blocks: [p(t("The City of Doors, perched on the inside of a ring atop an infinite spire."))],
            },
            {
                name: "Map",
                features: [
                    { id: "feat0001", name: "Hive Ward", type: "folder", rank: "a0" },
                    pin("feat0002", "Parisa's stand", { parentId: "feat0001", uri: "lk://resources/parisa01" }),
                    pin("feat0003", "Mortuary", { parentId: "feat0001", uri: "lk://resources/mortuary" }),
                    { id: "feat0004", name: "Lower Ward", type: "region", rank: "a1", polygon: [[0, 0], [1, 0], [1, 1]] },
                    pin("feat0005", "Bank of Abbathor", { parentId: "feat0004", uri: "lk://resources/bank0001" }),
                    // Not hidden itself, but links to a hidden article: LK auto-hides it.
                    pin("feat0006", "The Bazaar office", { uri: "lk://resources/shem0001" }),
                    pin("feat0007", "Unmarked door", { isHidden: true }),
                    { id: "feat0008", name: "DM markers", type: "folder", rank: "a2", isHidden: true },
                    pin("feat0009", "Ambush point", { parentId: "feat0008" }),
                ],
            },
        ],
    },
    {
        id: "bank0001",
        name: "Bank of Abbathor",
        parentId: "sigil001",
        tags: ["shop", "lower-ward"],
        tabs: [
            {
                name: "Overview",
                blocks: [
                    p(
                        t("Gregory's promissory note is honored here — for a decreasing value each visit. "),
                        t("The tellers are unfailingly polite about it."),
                    ),
                    secret(
                        p(
                            t("The vault's deepest ledger is kept for "),
                            mention("shem0001", "Shemeshka"),
                            t("."),
                        ),
                    ),
                ],
            },
        ],
    },
    {
        id: "morte001",
        name: "Morte",
        tags: ["npc", "party-companion", "met"],
        aliases: ["the mimir"],
        properties: [
            {
                id: "prop0001",
                kind: "keyValue",
                title: "Stats",
                rows: [{ key: "Species", text: "Mimir", content: [t("Mimir")] }],
            },
            {
                id: "prop0002",
                kind: "textField",
                title: "DM: true provenance",
                isHidden: true,
                children: [p(t("Not as dubious as he lets on."))],
            },
        ],
        tabs: [
            {
                name: "Overview",
                blocks: [
                    p(t("A sentient mimir of dubious provenance and unshakable good cheer.")),
                    p(t('Comedically unbothered by the party\'s respawns: "the Planes are weird, chief."')),
                ],
            },
            {
                name: "DM Notes",
                isHidden: true,
                blocks: [
                    h(2, "Wants"),
                    p(t("To stay useful enough that nobody asks where he came from.")),
                ],
            },
        ],
    },
    {
        id: "parisa01",
        name: "Parisa",
        parentId: "sigil001",
        tags: ["npc", "hive-ward", "met"],
        tabs: [
            {
                name: "Overview",
                blocks: [
                    p(
                        t("Bariaur tout with a theatrical sign. The first warm face the party meets after the "),
                        mention("mortuary", "Mortuary"),
                        t(". Rumored to owe money to "),
                        mention("shem0001", "Shemeshka"),
                        t("."),
                    ),
                ],
            },
        ],
    },
    {
        id: "mortuary",
        name: "Mortuary",
        parentId: "sigil001",
        tags: ["hive-ward", "dungeon"],
        tabs: [{ name: "Overview", blocks: [p(t("Where the party woke up."))] }],
    },
    {
        id: "campaign",
        name: "The Convergence Gambit",
        tabs: [
            { name: "Overview", blocks: [p(t("Campaign overview."))] },
            {
                name: "Campaign Timeline",
                timeline: {
                    lanes: [{ id: "lane0001", name: "Sessions", rank: "a0", size: "lg" }],
                    events: [
                        event("evt00001", 1, "Session 1: Grave Escape", { uri: "lk://resources/mortuary" }),
                        event("evt00002", 3, "Shemeshka takes notice", { uri: "lk://resources/shem0001", isHidden: true }),
                        event("evt00003", 4, "Session 2: A debt comes due", { uri: "lk://resources/shem0001" }),
                    ],
                },
            },
        ],
    },
    {
        id: "plots001",
        name: "Plots",
        isHidden: true,
        tabs: [{ name: "Overview", blocks: [p(t("Act containers and throughline subplots."))] }],
    },
    {
        id: "shem0001",
        name: "Shemeshka",
        parentId: "plots001",
        tags: ["npc", "shemeshka-network"],
        aliases: ["the Marauder"],
        tabs: [
            { name: "Overview", blocks: [p(t("Arcanaloth fixer. King of the Cross-Trade."))] },
            {
                name: "Endgame",
                isHidden: true,
                blocks: [secret(p(t("Crown-jewel secret — the Convergence.")))],
            },
        ],
    },
    {
        id: "items001",
        name: "Magic Items",
        tabs: [{ name: "Overview", blocks: [p(t("Items as they're crafted."))] }],
    },
    ...PLAYER_OPTIONS,
    itemTemplate("tplitem0", "Magic Item", ["Magic Item"], TEMPLATES_ROOT_ID),
    itemTemplate("tplitem1", "Consumable", ["Magic Item", "Consumable"], "tplitem0"),
    itemTemplate("tplitem2", "Equipment", ["Magic Item", "Equipment"], "tplitem0"),
    itemTemplate("tplitem3", "Wondrous Item", ["Magic Item", "Wondrous Item"], "tplitem0"),
    {
        id: "tplchar1",
        name: "Character",
        parentId: TEMPLATES_ROOT_ID,
        tags: ["npc"],
        tabs: [
            { name: "Overview", blocks: [h(2, "Appearance"), h(2, "Wants")] },
            { name: "DM Notes", isHidden: true, blocks: [h(2, "Secrets")] },
        ],
    },
    {
        id: "tplshop1",
        name: "Shop",
        parentId: TEMPLATES_ROOT_ID,
        tags: ["shop"],
        tabs: [{ name: "Overview", blocks: [h(2, "Wares")] }],
    },
    {
        id: "tplshop2",
        name: "Proprietor",
        parentId: "tplshop1",
        tags: ["npc"],
        tabs: [{ name: "Overview", blocks: [h(2, "Wants")] }],
    },
];

export class FakeLegendKeeperClient implements LegendKeeperClient {
    readonly backend = "fake";

    private rows = new Map<string, Row>();
    /** Trashed resources, with the delete that took them, so a restore brings back the same set. */
    private trash = new Map<string, { row: Row; batch: number }>();
    /** Feeds the ids of resources, documents and blocks created by writes. */
    private created = 0;

    constructor() {
        SEED.forEach((seed, index) => this.seed(seed, index));
    }

    private seed(seed: SeedResource, index: number): void {
        const blocks = new Map<string, DocumentBlocks>();
        const features = new Map<string, MapFeature[]>();
        const timelines = new Map<string, { lanes: TimelineLane[]; events: TimelineEvent[] }>();
        const documents: LKDocument[] = seed.tabs.map((tab, tabIndex) => {
            const id = `${seed.id}d${tabIndex}`;
            let type: LKDocument["type"] = "page";
            if (tab.features) {
                type = "map";
                features.set(id, tab.features);
            } else if (tab.timeline) {
                type = "time";
                timelines.set(id, tab.timeline);
            } else {
                blocks.set(id, { id, version: "1", schema: 1, text: "", blocks: tab.blocks ?? [] });
            }
            return {
                id,
                name: tab.name,
                type,
                rank: `a${tabIndex}`,
                isHidden: tab.isHidden ?? false,
                createdAt: STAMP,
                updatedAt: STAMP,
            };
        });
        this.rows.set(seed.id, {
            resource: {
                id: seed.id,
                name: seed.name,
                parentId: seed.parentId,
                tags: seed.tags ?? [],
                aliases: seed.aliases ?? [],
                rank: `a${index}`,
                isHidden: seed.isHidden ?? false,
                permissions: {},
                documents,
                properties: seed.properties ?? [],
                createdAt: STAMP,
                updatedAt: STAMP,
            },
            blocks,
            features,
            timelines,
        });
    }

    private row(resourceId: string): Row {
        const row = this.rows.get(resourceId);
        if (!row) throw new Error(`Resource not found: ${resourceId}`);
        return row;
    }

    async listResources(options: { parentId?: string } = {}): Promise<ResourceListItem[]> {
        return [...this.rows.values()]
            .map(({ resource }) => resource)
            .filter((r) => options.parentId === undefined || r.parentId === options.parentId)
            .map((r) => ({
                id: r.id,
                name: r.name,
                parentId: r.parentId ?? null,
                tags: r.tags,
                aliases: r.aliases,
                rank: r.rank,
                isHidden: r.isHidden,
                documents: r.documents.map(({ id, name, type }) => ({ id, name, type })),
                createdAt: r.createdAt,
                updatedAt: r.updatedAt,
            }));
    }

    async getResource(resourceId: string): Promise<Resource> {
        return this.row(resourceId).resource;
    }

    async getDocumentBlocks(resourceId: string, documentId: string): Promise<DocumentBlocks> {
        const doc = this.row(resourceId).blocks.get(documentId);
        if (!doc) throw new Error(`Document not found: ${documentId}`);
        return doc;
    }

    async listMapFeatures(resourceId: string, documentId: string): Promise<MapFeature[]> {
        const features = this.row(resourceId).features.get(documentId);
        if (!features) throw new Error(`Map document not found: ${documentId}`);
        return features;
    }

    async listTimelineLanes(resourceId: string, documentId: string): Promise<TimelineLane[]> {
        return this.timeline(resourceId, documentId).lanes;
    }

    async listTimelineEvents(resourceId: string, documentId: string): Promise<TimelineEvent[]> {
        return this.timeline(resourceId, documentId).events;
    }

    private timeline(resourceId: string, documentId: string) {
        const timeline = this.row(resourceId).timelines.get(documentId);
        if (!timeline) throw new Error(`Timeline document not found: ${documentId}`);
        return timeline;
    }

    async createFromTemplate(params: {
        templateId: string;
        name: string;
        parentId?: string;
    }): Promise<Resource> {
        const source = this.row(params.templateId);
        if (!this.isTemplate(source.resource)) throw new Error(`Not a template: ${params.templateId}`);
        if (params.parentId) this.row(params.parentId);

        const id = `new${++this.created}`;
        const blocks = new Map<string, DocumentBlocks>();
        const documents = source.resource.documents.map((doc, docIndex) => {
            const copy = { ...doc, id: `${id}d${docIndex}` };
            const content = source.blocks.get(doc.id);
            if (content) blocks.set(copy.id, { ...structuredClone(content), id: copy.id });
            return copy;
        });
        const resource: Resource = {
            ...structuredClone(source.resource),
            id,
            name: params.name,
            parentId: params.parentId,
            rank: `z${this.created}`,
            documents,
        };
        this.rows.set(id, { resource, blocks, features: new Map(), timelines: new Map() });
        return resource;
    }

    async createResource(params: {
        name: string;
        parentId?: string;
        tags?: string[];
        isHidden?: boolean;
        documents: { name: string; type: "page"; blocks: Block[] }[];
    }): Promise<Resource> {
        if (params.parentId) this.row(params.parentId);
        // As in the API, the request is validated whole before anything exists.
        for (const doc of params.documents) {
            const walk = (blocks: Block[]): void => {
                for (const block of blocks) {
                    if (block.kind === "image" && !block.url.startsWith(ASSET_HOST)) {
                        throw new Error(`VALIDATION_ERROR: ${block.url} is not an asset of this project`);
                    }
                    if ("children" in block && block.children) walk(block.children);
                }
            };
            walk(structuredClone(doc.blocks));
        }

        const id = `new${++this.created}`;
        const blocks = new Map<string, DocumentBlocks>();
        const documents: LKDocument[] = params.documents.map((doc, docIndex) => {
            const docId = `${id}d${docIndex}`;
            const content = structuredClone(doc.blocks);
            this.giveIds(content);
            blocks.set(docId, { id: docId, version: "1", schema: 1, text: "", blocks: content });
            return {
                id: docId,
                name: doc.name,
                type: doc.type,
                rank: `a${docIndex}`,
                isHidden: false,
                createdAt: STAMP,
                updatedAt: STAMP,
            };
        });
        const resource: Resource = {
            id,
            name: params.name,
            parentId: params.parentId,
            tags: params.tags ?? [],
            aliases: [],
            rank: `z${this.created}`,
            isHidden: params.isHidden ?? false,
            permissions: {},
            documents,
            properties: [],
            createdAt: STAMP,
            updatedAt: STAMP,
        };
        this.rows.set(id, { resource, blocks, features: new Map(), timelines: new Map() });
        return resource;
    }

    async updateResource(resourceId: string, changes: ResourceChanges): Promise<Resource> {
        const { resource } = this.row(resourceId);
        const { banner, ...fields } = changes;
        if (banner?.url !== undefined && banner.url !== null && !banner.url.startsWith(ASSET_HOST)) {
            throw new Error(`VALIDATION_ERROR: ${banner.url} is not an image asset of this project`);
        }
        Object.assign(resource, Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)));
        if (banner) resource.banner = { ...resource.banner, ...banner } as Resource["banner"];
        return resource;
    }

    async moveResource(resourceId: string, move: ResourceMove): Promise<Resource> {
        const { resource } = this.row(resourceId);
        const parentId = move.parentId === undefined ? resource.parentId : (move.parentId ?? undefined);
        for (let at = parentId; at && at !== TEMPLATES_ROOT_ID; at = this.row(at).resource.parentId ?? undefined) {
            if (at === resourceId) throw new Error("VALIDATION_ERROR: a resource cannot move under itself");
        }
        const siblings = [...this.rows.values()]
            .map((r) => r.resource)
            .filter((r) => r.id !== resourceId && (r.parentId ?? undefined) === parentId)
            .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
        const anchor = move.after ?? move.before;
        let at = siblings.length;
        if (anchor !== undefined) {
            at = siblings.findIndex((r) => r.id === anchor);
            if (at < 0) throw new Error(`VALIDATION_ERROR: ${anchor} is not a child of the destination parent`);
            if (move.after !== undefined) at++;
        }
        siblings.splice(at, 0, resource);
        // The fake can afford to re-rank every sibling; the API places one rank between two.
        siblings.forEach((r, i) => (r.rank = `m${String(i).padStart(4, "0")}`));
        resource.parentId = parentId;
        return resource;
    }

    async deleteResource(resourceId: string, cascade: boolean): Promise<void> {
        this.row(resourceId);
        const doomed = [resourceId];
        for (let i = 0; i < doomed.length; i++) {
            for (const { resource } of this.rows.values()) if (resource.parentId === doomed[i]) doomed.push(resource.id);
        }
        if (doomed.length > 1 && !cascade) throw new Error("HAS_CHILDREN: the resource has children; pass cascade");
        const batch = ++this.created;
        for (const id of doomed) {
            this.trash.set(id, { row: this.row(id), batch });
            this.rows.delete(id);
        }
    }

    async restoreResource(resourceId: string): Promise<Resource> {
        const trashed = this.trash.get(resourceId);
        if (!trashed) throw new Error(`NOT_DELETED: ${resourceId} is not in the trash`);
        for (const [id, { row, batch }] of this.trash) {
            if (batch !== trashed.batch) continue;
            this.rows.set(id, row);
            this.trash.delete(id);
        }
        const { resource } = trashed.row;
        if (resource.parentId && resource.parentId !== TEMPLATES_ROOT_ID && !this.rows.has(resource.parentId)) {
            resource.parentId = undefined;
        }
        return resource;
    }

    async createDocument(resourceId: string, doc: DocumentCreate): Promise<LKDocument> {
        const row = this.row(resourceId);
        const id = `${resourceId}d${++this.created}`;
        const created: LKDocument = {
            id,
            name: doc.name,
            type: doc.type,
            rank: `z${this.created}`,
            isHidden: doc.isHidden ?? false,
            isFullWidth: doc.isFullWidth ?? false,
            createdAt: STAMP,
            updatedAt: STAMP,
        };
        row.resource.documents.push(created);
        if (doc.type === "page" || doc.type === "blank") {
            row.blocks.set(id, { id, version: "1", schema: 1, text: "", blocks: [] });
        } else if (doc.type === "map") {
            row.features.set(id, []);
        } else if (doc.type === "time") {
            row.timelines.set(id, { lanes: [], events: [] });
        }
        return created;
    }

    async updateDocument(resourceId: string, documentId: string, changes: DocumentChanges): Promise<LKDocument> {
        const doc = this.document(resourceId, documentId);
        Object.assign(doc, Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)));
        return doc;
    }

    async deleteDocument(resourceId: string, documentId: string): Promise<void> {
        const { resource } = this.row(resourceId);
        this.document(resourceId, documentId);
        resource.documents = resource.documents.filter((d) => d.id !== documentId);
    }

    private document(resourceId: string, documentId: string): LKDocument {
        const doc = this.row(resourceId).resource.documents.find((d) => d.id === documentId);
        if (!doc) throw new Error(`NOT_FOUND: no document ${documentId} in ${resourceId}`);
        return doc;
    }

    async createProperty(
        host: PropertyHost,
        property: PropertyCreate,
        ifMatch?: string,
    ): Promise<{ id: string; version?: string }> {
        const { list, bump } = await this.properties(host, ifMatch);
        const { before, after, ...fields } = property;
        const created = { ...structuredClone(fields), id: fields.id ?? `prop${++this.created}` } as PropertyBlock;
        if (list.some((p) => p.id === created.id)) throw new Error(`DUPLICATE_ID: property ${created.id} exists`);
        const anchor = after ?? before;
        let at = list.length;
        if (anchor !== undefined) {
            at = list.findIndex((p) => p.id === anchor);
            if (at < 0) throw new Error(`NOT_FOUND: no property ${anchor}`);
            if (after !== undefined) at++;
        }
        list.splice(at, 0, created);
        return { id: created.id!, version: bump() };
    }

    async updateProperty(
        host: PropertyHost,
        propertyId: string,
        changes: PropertyUpdate,
        ifMatch?: string,
    ): Promise<{ version?: string }> {
        const { list, bump } = await this.properties(host, ifMatch);
        const property = list.find((p) => p.id === propertyId);
        if (!property) throw new Error(`NOT_FOUND: no property ${propertyId}`);
        const fields = Object.entries(structuredClone(changes)).filter(([, v]) => v !== undefined);
        for (const [key] of fields) {
            const allowed = ["title", "isTitleHidden", "isHidden", "rank"].includes(key) || key in property;
            if (!allowed) throw new Error(`VALIDATION_ERROR: a ${property.kind} property has no field ${key}`);
        }
        Object.assign(property, Object.fromEntries(fields));
        return { version: bump() };
    }

    async deleteProperty(host: PropertyHost, propertyId: string, ifMatch?: string): Promise<{ version?: string }> {
        const { list, bump } = await this.properties(host, ifMatch);
        const at = list.findIndex((p) => p.id === propertyId);
        if (at < 0) throw new Error(`NOT_FOUND: no property ${propertyId}`);
        list.splice(at, 1);
        return { version: bump() };
    }

    /** The properties of a sidebar or an infobox, and how to mark the page changed after a write to them. */
    private async properties(
        host: PropertyHost,
        ifMatch?: string,
    ): Promise<{ list: PropertyBlock[]; bump: () => string | undefined }> {
        if (!("infoboxId" in host)) return { list: this.row(host.resourceId).resource.properties, bump: () => undefined };
        const doc = await this.unchanged(host.resourceId, host.documentId, ifMatch);
        const { siblings, position } = this.locate(doc, host.infoboxId);
        const infobox = siblings[position];
        if (infobox.kind !== "infobox") throw new Error(`NOT_FOUND: block ${host.infoboxId} is not an infobox`);
        return {
            list: infobox.rows,
            bump: () => (doc.version = String(Number(doc.version) + 1)),
        };
    }

    async assignBlockIds(resourceId: string, documentId: string): Promise<void> {
        const doc = await this.getDocumentBlocks(resourceId, documentId);
        this.giveIds(doc.blocks);
        doc.version = String(Number(doc.version) + 1);
    }

    async replaceDocumentBlocks(
        resourceId: string,
        documentId: string,
        blocks: Block[],
        ifMatch?: string,
    ): Promise<DocumentBlocks> {
        const doc = await this.unchanged(resourceId, documentId, ifMatch);
        const held = new Set(doc.blocks.filter((b) => b.kind === "unsupported").map((b) => b.id));
        // As in the API, an image is an asset of the project or one the page already holds.
        const heldImages = new Set(doc.blocks.flatMap((b) => (b.kind === "image" ? [b.url] : [])));
        for (const block of blocks) {
            if (block.kind === "unsupported" && !(block.id && held.has(block.id))) {
                throw new Error(`UNSUPPORTED_KIND: the document holds no unsupported block ${block.id}`);
            }
            if (block.kind === "image" && !block.url.startsWith(ASSET_HOST) && !heldImages.has(block.url)) {
                throw new Error(`VALIDATION_ERROR: ${block.url} is not an image asset of this project`);
            }
        }
        doc.blocks = structuredClone(blocks);
        this.giveIds(doc.blocks);
        doc.version = String(Number(doc.version) + 1);
        return doc;
    }

    async insertBlock(
        resourceId: string,
        documentId: string,
        block: Block,
        at: BlockPlacement,
        ifMatch?: string,
    ): Promise<{ id: string; version: string }> {
        const doc = await this.unchanged(resourceId, documentId, ifMatch);
        const copy = structuredClone(block);
        this.giveIds([copy]);
        const sibling = at.after ?? at.before;
        if (sibling !== undefined) {
            const { siblings, position } = this.locate(doc, sibling);
            siblings.splice(at.after !== undefined ? position + 1 : position, 0, copy);
        } else if (at.parent !== undefined) {
            const { siblings, position } = this.locate(doc, at.parent);
            const parent = siblings[position];
            if (!("children" in parent) || !parent.children) {
                throw new Error(`INVALID_CONTENT: block ${at.parent} holds no blocks`);
            }
            (parent.children as Block[]).push(copy);
        } else {
            doc.blocks.push(copy);
        }
        doc.version = String(Number(doc.version) + 1);
        return { id: copy.id!, version: doc.version };
    }

    async replaceBlock(
        resourceId: string,
        documentId: string,
        blockId: string,
        block: Block,
        ifMatch?: string,
    ): Promise<{ version: string }> {
        const doc = await this.unchanged(resourceId, documentId, ifMatch);
        const { siblings, position } = this.locate(doc, blockId);
        const copy = { ...structuredClone(block), id: blockId };
        this.giveIds([copy]);
        siblings[position] = copy;
        doc.version = String(Number(doc.version) + 1);
        return { version: doc.version };
    }

    async deleteBlock(resourceId: string, documentId: string, blockId: string, ifMatch?: string): Promise<void> {
        const doc = await this.unchanged(resourceId, documentId, ifMatch);
        const { siblings, position } = this.locate(doc, blockId);
        siblings.splice(position, 1);
        doc.version = String(Number(doc.version) + 1);
    }

    async moveBlock(
        resourceId: string,
        documentId: string,
        blockId: string,
        at: BlockPlacement,
        ifMatch?: string,
    ): Promise<{ version: string }> {
        const doc = await this.unchanged(resourceId, documentId, ifMatch);
        const { siblings, position } = this.locate(doc, blockId);
        const [block] = siblings.splice(position, 1);
        const within = (id: string) => {
            try {
                this.locate({ ...doc, blocks: [block] }, id);
                return true;
            } catch {
                return false;
            }
        };
        const anchor = at.after ?? at.before ?? at.parent;
        if (anchor === undefined || anchor === blockId || within(anchor)) {
            siblings.splice(position, 0, block);
            throw new Error("INVALID_CONTENT: a block cannot move into itself, and needs one placement");
        }
        const place = this.locate(doc, anchor);
        if (at.parent !== undefined) {
            const parent = place.siblings[place.position];
            if (!("children" in parent) || !parent.children) {
                siblings.splice(position, 0, block);
                throw new Error(`INVALID_CONTENT: block ${at.parent} holds no blocks`);
            }
            (parent.children as Block[]).push(block);
        } else {
            place.siblings.splice(at.after !== undefined ? place.position + 1 : place.position, 0, block);
        }
        doc.version = String(Number(doc.version) + 1);
        return { version: doc.version };
    }

    /** The document, or a throw if it changed since `ifMatch`. */
    private async unchanged(resourceId: string, documentId: string, ifMatch?: string): Promise<DocumentBlocks> {
        const doc = await this.getDocumentBlocks(resourceId, documentId);
        if (ifMatch !== undefined && ifMatch !== doc.version) {
            throw new Error(`Document ${documentId} changed since version ${ifMatch}`);
        }
        return doc;
    }

    /** A block's place in the tree: the array that holds it and its position there. */
    private locate(doc: DocumentBlocks, blockId: string): { siblings: Block[]; position: number } {
        const search = (siblings: Block[]): { siblings: Block[]; position: number } | undefined => {
            for (const [position, block] of siblings.entries()) {
                if (block.id === blockId) return { siblings, position };
                const found = "children" in block && block.children ? search(block.children as Block[]) : undefined;
                if (found) return found;
            }
            return undefined;
        };
        const found = search(doc.blocks);
        if (!found) throw new Error(`BLOCK_NOT_FOUND: no block ${blockId} in document ${doc.id}`);
        return found;
    }

    async uploadImage(params: {
        data: Uint8Array;
        contentType: ImageContentType;
        name: string;
        folder?: string;
    }): Promise<{ id: string; url: string }> {
        const id = `asset${++this.created}`;
        return { id, url: `${ASSET_HOST}${id}` };
    }

    private giveIds(blocks: Block[]): void {
        for (const block of blocks) {
            if (!block.id) block.id = `blk${++this.created}`;
            if ("children" in block && block.children) this.giveIds(block.children);
        }
    }

    /** As in the API, a resource under a template is a template too. */
    private isTemplate(resource: Resource): boolean {
        let parentId = resource.parentId;
        while (parentId && parentId !== TEMPLATES_ROOT_ID) parentId = this.rows.get(parentId)?.resource.parentId;
        return parentId === TEMPLATES_ROOT_ID;
    }

    /** As in the API, search never returns templates. */
    async search(query: string, limit = 32): Promise<SearchResult[]> {
        const needle = query.toLowerCase();
        if (!needle) return [];
        return [...this.rows.values()]
            .filter(({ resource }) => !this.isTemplate(resource))
            .filter(({ resource }) =>
                [resource.name, ...resource.aliases].some((name) =>
                    name.toLowerCase().includes(needle),
                ),
            )
            .slice(0, limit)
            .map(({ resource }) => ({
                resource: {
                    id: resource.id,
                    name: resource.name,
                    parentId: resource.parentId ?? null,
                    tags: resource.tags,
                },
            }));
    }
}
