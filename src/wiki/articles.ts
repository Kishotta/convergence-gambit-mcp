/**
 * The small general tools for whole articles and their tabs:
 *
 * - create_article: an article of any kind, copied from a template or
 *   blank. The create_* tools for spells, items and so on know their
 *   kind's shape; this one knows none, and is for everything else
 *   (locations, NPCs, sessions, folders), to be filled in afterwards with
 *   edit_page and edit_properties. It starts hidden unless asked otherwise:
 *   per the charter (§2–3) nothing reaches players until it is revealed.
 * - edit_article: name, aliases, place in the tree, icon, banner, and
 *   hidden or revealed. Tags stay with edit_tags.
 * - edit_tabs: add, rename, hide, reveal and delete tabs.
 * - delete_article and restore_article: the trash, both ways.
 *
 * Visibility changes are never a side effect. Each is asked for by name and
 * reported in words that say who can now see what (charter §2's element and
 * tab layers), along with what follows from the tree: revealing an article
 * under a hidden ancestor reveals nothing yet, and hiding one hides its
 * whole subtree.
 */

import {
    TEMPLATES_ROOT_ID,
    type Block,
    type DocumentChanges,
    type DocumentType,
    type LegendKeeperClient,
    type ResourceChanges,
    type ResourceListItem,
    type ResourceMove,
} from "../lk/types";
import { fetchImage, findByName, uniqueTags, type Created } from "./create";
import { composeForWrite } from "./edit";
import type { ResourceIndex } from "./index";

const NOTHING_WRITTEN = "Nothing was written.";
const NOTHING_CREATED = "Nothing was created.";
/** Where banner images are stored in the asset library. */
const BANNER_FOLDER = "Banners";

// ---------------------------------------------------------------------------
// create_article
// ---------------------------------------------------------------------------

export interface CreateArticleInput {
    name: string;
    /** Where it goes; null for the top level of the wiki. */
    parentId: string | null;
    /** A template's id, or its name (a nested template by "Parent / Child"). */
    template?: string;
    tags: string[];
    hidden: boolean;
    /** Without a template: the first page tab's name and markdown. */
    tabName: string;
    markdown?: string;
    /** Create even when the parent already holds an article with this name. */
    allowDuplicate: boolean;
}

export async function createArticle(
    lk: LegendKeeperClient,
    index: ResourceIndex,
    input: CreateArticleInput,
): Promise<Created> {
    if (input.parentId !== null) {
        const parent = index.get(input.parentId);
        if (!parent) throw new Error(`There is no article ${input.parentId} to create it under. ${NOTHING_CREATED}`);
        if (index.isTemplate(input.parentId)) {
            throw new Error(`${parent.name} is a template, not an article. ${NOTHING_CREATED}`);
        }
    }
    if (!input.allowDuplicate) {
        const twin = findByName(index.children(input.parentId), input.name);
        if (twin) {
            throw new Error(
                `"${fullPath(index, twin.id)}" already exists (${twin.id}). ${NOTHING_CREATED} ` +
                    "Edit that one, or pass allowDuplicate if a second article of the same name is meant.",
            );
        }
    }
    const parentId = input.parentId ?? undefined;
    const notes: string[] = [];

    if (input.template === undefined) {
        const blocks: Block[] = input.markdown ? attempt(() => composeForWrite(input.markdown!), NOTHING_CREATED) : [];
        const created = await lk.createResource({
            name: input.name,
            parentId,
            tags: uniqueTags(input.tags),
            isHidden: input.hidden,
            documents: [{ name: input.tabName, type: "page", blocks }],
        });
        return { id: created.id, notes };
    }

    if (input.markdown !== undefined) {
        throw new Error(
            "`markdown` is for a blank article. A copy of a template keeps the template's content; " +
                `create it, then fill it in with edit_page and edit_properties. ${NOTHING_CREATED}`,
        );
    }
    const template = findAnyTemplate(index, input.template);
    const created = await lk.createFromTemplate({ templateId: template.id, name: input.name, parentId });
    // A template's own tags and visibility are not the article's: tags merge, visibility is set.
    const tags = uniqueTags([...template.tags, ...input.tags]);
    try {
        await lk.updateResource(created.id, { tags, isHidden: input.hidden });
    } catch (err) {
        throw new Error(
            `"${input.name}" was created (${created.id}) from ${template.name}, but setting its tags and ` +
                `visibility failed: ${err instanceof Error ? err.message : String(err)}. ` +
                "Check with read_article; fix with edit_tags and edit_article.",
        );
    }
    notes.push(`Copied from the template "${fullPath(index, template.id)}" (${template.id}).`);
    if (template.tags.length) notes.push(`Kept the template's tags: ${template.tags.join(", ")}. Remove any that don't fit with edit_tags.`);
    const nested = index.children(template.id);
    if (nested.length) notes.push(`The template's nested articles were copied with it: ${nested.map((r) => r.name).join(", ")}.`);
    return { id: created.id, notes };
}

/** A template by id, by name, or by its path under the templates root ("Magic Item / Consumable"). */
function findAnyTemplate(index: ResourceIndex, wanted: string): ResourceListItem {
    if (index.isTemplate(wanted)) return index.get(wanted)!;
    const all: ResourceListItem[] = [];
    const walk = (parent: string) =>
        index.children(parent).forEach((t) => {
            all.push(t);
            walk(t.id);
        });
    walk(TEMPLATES_ROOT_ID);
    const norm = (s: string) => s.trim().toLowerCase().replace(/\s*\/\s*/g, " / ");
    const path = (t: ResourceListItem): string => {
        const parent = t.parentId && t.parentId !== TEMPLATES_ROOT_ID ? index.get(t.parentId) : undefined;
        return parent ? `${path(parent)} / ${t.name}` : t.name;
    };
    const matches = all.filter((t) => norm(path(t)) === norm(wanted) || norm(t.name) === norm(wanted));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
        throw new Error(
            `"${wanted}" names ${matches.length} templates: ${matches.map((t) => `${path(t)} (${t.id})`).join(", ")}. ` +
                `Pass the id. ${NOTHING_CREATED}`,
        );
    }
    throw new Error(`There is no template "${wanted}" (see list_templates). ${NOTHING_CREATED}`);
}

// ---------------------------------------------------------------------------
// edit_article
// ---------------------------------------------------------------------------

export const ICON_SHAPES = ["pin", "diamond", "flag", "marker", "shield", "circle", "banner", "arch", "none"] as const;

export interface EditArticleInput {
    resourceId: string;
    name?: string;
    aliases?: { add?: string[]; remove?: string[]; set?: string[] };
    hidden?: boolean;
    /** A new parent: an article id, or null for the top level. */
    parentId?: string | null;
    /** A sibling (under the new parent, if one is given) to go after or before. */
    after?: string;
    before?: string;
    icon?: { glyph?: string; color?: string; shape?: (typeof ICON_SHAPES)[number] };
    /** A web image to copy into the asset library and show as the banner; null turns the banner off. */
    bannerImageUrl?: string | null;
}

export async function editArticle(
    lk: LegendKeeperClient,
    index: ResourceIndex,
    input: EditArticleInput,
): Promise<string> {
    const resource = await lk.getResource(input.resourceId);
    const report: string[] = [];
    const changes: ResourceChanges = {};

    if (input.name !== undefined && input.name !== resource.name) {
        changes.name = input.name;
        report.push(`Renamed from "${resource.name}" to "${input.name}". Mentions follow the article; unlinked mentions of the old name in text do not.`);
    }

    if (input.aliases) {
        const { add = [], remove = [], set } = input.aliases;
        if (set && (add.length || remove.length)) throw new Error(`Give aliases \`set\` alone, or \`add\`/\`remove\`. ${NOTHING_WRITTEN}`);
        const gone = new Set(remove.map((a) => a.trim().toLowerCase()));
        const next = set
            ? uniqueTags(set)
            : uniqueTags([...resource.aliases.filter((a) => !gone.has(a.trim().toLowerCase())), ...add]);
        if (next.join("\n") !== resource.aliases.join("\n")) {
            changes.aliases = next;
            report.push(`Aliases: ${next.length ? next.join(", ") : "none"} (were ${resource.aliases.join(", ") || "none"}).`);
        }
    }

    if (input.icon) {
        const { glyph, color, shape } = input.icon;
        if (glyph !== undefined) changes.iconGlyph = glyph;
        if (color !== undefined) changes.iconColor = color;
        if (shape !== undefined) changes.iconShape = shape;
        report.push(`Icon: ${[glyph && `glyph ${glyph}`, color && `color ${color}`, shape && `shape ${shape}`].filter(Boolean).join(", ")}.`);
    }

    if (input.bannerImageUrl === null) {
        if (resource.banner?.enabled) {
            changes.banner = { ...resource.banner, enabled: false };
            report.push("Banner turned off.");
        }
    } else if (input.bannerImageUrl !== undefined) {
        const image = await fetchImage(input.bannerImageUrl).catch((err) => {
            throw new Error(`${err instanceof Error ? err.message.replace(/ Nothing was created\.$/, "") : String(err)}. ${NOTHING_WRITTEN}`);
        });
        const stored = await lk.uploadImage({ ...image, name: `${resource.name} banner`, folder: BANNER_FOLDER });
        // yPosition is where the image is cropped; an unknown banner starts centred.
        changes.banner = { enabled: true, url: stored.url, yPosition: resource.banner?.yPosition ?? 50 };
        report.push("Banner set (the image was copied into the asset library).");
    }

    if (input.hidden !== undefined && input.hidden !== resource.isHidden) changes.isHidden = input.hidden;

    const move: ResourceMove = {};
    if (input.parentId !== undefined) move.parentId = input.parentId;
    if (input.after !== undefined) move.after = input.after;
    if (input.before !== undefined) move.before = input.before;
    if (move.after !== undefined && move.before !== undefined) throw new Error(`Give at most one of \`after\` and \`before\`. ${NOTHING_WRITTEN}`);
    const moving = Object.keys(move).length > 0;
    const parent = move.parentId === undefined ? (resource.parentId ?? null) : move.parentId;
    if (moving) {
        if (parent !== null && !index.get(parent)) throw new Error(`There is no article ${parent} to move it under. ${NOTHING_WRITTEN}`);
        if (parent !== null && (parent === resource.id || index.ancestors(parent).some((a) => a.id === resource.id))) {
            throw new Error(`An article can't move under itself or its own descendants. ${NOTHING_WRITTEN}`);
        }
        for (const anchor of [move.after, move.before]) {
            if (anchor !== undefined && (index.get(anchor)?.parentId ?? null) !== parent) {
                throw new Error(`${anchor} is not a sibling under the destination. ${NOTHING_WRITTEN}`);
            }
        }
    }

    if (!Object.keys(changes).length && !moving) return "Nothing to change: the article already reads that way.";

    if (Object.keys(changes).length) await lk.updateResource(resource.id, changes);
    if (moving) {
        try {
            await lk.moveResource(resource.id, move);
            report.push(moveReport(index, parent, move));
        } catch (err) {
            const done = Object.keys(changes).length ? ` The other changes were made:\n- ${report.join("\n- ")}` : "";
            throw new Error(`Moving failed: ${err instanceof Error ? err.message : String(err)}.${done}`);
        }
    }
    if (changes.isHidden !== undefined || moving) {
        report.push(visibilityReport(index, resource.id, changes.isHidden ?? resource.isHidden, parent));
    }
    return report.map((line) => `- ${line}`).join("\n");
}

/**
 * Who can see the article now, from where it ends up and its own setting,
 * against who could before. The index predates the change, which is what
 * "before" needs; "after" is worked out from the new parent's chain.
 */
function visibilityReport(index: ResourceIndex, id: string, hidden: boolean, parentId: string | null): string {
    const wasVisible = index.isPlayerVisible(id);
    const chain = parentId === null ? [] : [...index.ancestors(parentId), index.get(parentId)!];
    const blocker = chain.find((a) => a.isHidden);
    const below = index.inTreeOrder(id).length;
    if (hidden) {
        return (
            (wasVisible ? "HIDDEN from players now." : "Hidden from players, as before.") +
            (below ? ` So is everything below it (${below} article(s)), whatever their own setting.` : "")
        );
    }
    if (blocker) {
        return (
            `Not hidden itself, but players can't see it: "${blocker.name}" (${blocker.id}) above it is hidden. ` +
            "It appears when that is revealed."
        );
    }
    if (wasVisible) return "Players can see it, as before.";
    return (
        "REVEALED to players: its visible tabs and non-secret content" +
        (below ? `, and the ${below} article(s) below it except any hidden themselves` : "") +
        ". Check it with read_article and audience player."
    );
}

function moveReport(index: ResourceIndex, parentId: string | null, move: ResourceMove): string {
    const where = parentId === null ? "the top level" : `"${fullPath(index, parentId)}"`;
    const anchor = move.after ?? move.before;
    const order = anchor === undefined ? "" : `, ${move.after ? "after" : "before"} ${index.get(anchor)?.name ?? anchor}`;
    return `Moved under ${where}${order}.`;
}

// ---------------------------------------------------------------------------
// edit_tabs
// ---------------------------------------------------------------------------

export const TAB_TYPES = ["page", "map", "time", "board"] as const;

export type TabOperation =
    | { op: "add"; name: string; type: (typeof TAB_TYPES)[number]; hidden?: boolean; markdown?: string }
    | { op: "rename"; documentId: string; name: string }
    | { op: "hide"; documentId: string }
    | { op: "reveal"; documentId: string }
    | { op: "delete"; documentId: string };

export async function editTabs(
    lk: LegendKeeperClient,
    index: ResourceIndex,
    resourceId: string,
    operations: TabOperation[],
): Promise<string> {
    const resource = await lk.getResource(resourceId);
    const articleVisible = index.isPlayerVisible(resourceId);
    const deleted = new Set<string>();

    // Check everything first.
    const planned = operations.map((operation, i) => {
        const fail = (why: string) => new Error(`Operation ${i + 1} (${operation.op}): ${why}. ${NOTHING_WRITTEN}`);
        if (operation.op === "add") {
            if (operation.markdown !== undefined && operation.type !== "page") throw fail("only a page tab takes markdown");
            const blocks = operation.markdown === undefined ? undefined : attempt(() => composeForWrite(operation.markdown!), "", fail);
            return { operation, blocks };
        }
        const doc = resource.documents.find((d) => d.id === operation.documentId);
        if (!doc) {
            throw fail(
                `${operation.documentId} is not a tab of ${resource.name}. Tabs: ` +
                    resource.documents.map((d) => `${d.name} (${d.id})`).join(", "),
            );
        }
        if (deleted.has(doc.id)) throw fail(`tab "${doc.name}" is deleted by an earlier operation in this call`);
        if (operation.op === "delete") {
            if (resource.documents.length - deleted.size <= 1) throw fail("an article keeps at least one tab");
            deleted.add(doc.id);
        }
        return { operation, doc, blocks: undefined };
    });

    const report: string[] = [];
    for (const [i, { operation, doc, blocks }] of planned.entries()) {
        try {
            if (operation.op === "add") {
                const hidden = operation.hidden ?? false;
                const created = await lk.createDocument(resourceId, { name: operation.name, type: operation.type as DocumentType, isHidden: hidden });
                let line = `${i + 1}. Added ${operation.type} tab "${operation.name}" (${created.id}): ${tabLayer(hidden, articleVisible)}.`;
                if (blocks?.length) {
                    const page = await lk.getDocumentBlocks(resourceId, created.id);
                    await lk.replaceDocumentBlocks(resourceId, created.id, blocks, page.version);
                    line += " Its content was written.";
                }
                report.push(line);
                continue;
            }
            const changes: DocumentChanges = {};
            if (operation.op === "rename" && operation.name === doc!.name) {
                report.push(`${i + 1}. Tab "${doc!.name}" already has that name.`);
                continue;
            }
            if (operation.op === "rename") changes.name = operation.name;
            if (operation.op === "hide") changes.isHidden = true;
            if (operation.op === "reveal") changes.isHidden = false;
            if (operation.op === "delete") {
                await lk.deleteDocument(resourceId, doc!.id);
                report.push(`${i + 1}. Deleted tab "${doc!.name}" (${doc!.id}). It is in the project's trash, and can be restored from there in the app.`);
                continue;
            }
            await lk.updateDocument(resourceId, doc!.id, changes);
            if (operation.op === "rename") report.push(`${i + 1}. Renamed tab "${doc!.name}" to "${operation.name}". Deep links by the old tab name break.`);
            else if (operation.op === "hide") report.push(`${i + 1}. Tab "${doc!.name}" is now HIDDEN: DM only.`);
            else {
                const now = articleVisible
                    ? "REVEALED, players can read it now, all but its secret blocks"
                    : "unhidden, but the article itself is hidden from players, so they see it once that is revealed";
                report.push(`${i + 1}. Tab "${doc!.name}" ${now}.`);
            }
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            if (!report.length) throw new Error(`Operation ${i + 1} failed: ${reason}. ${NOTHING_WRITTEN}`);
            throw new Error(
                [`Operation ${i + 1} of ${planned.length} failed: ${reason}. Those before it applied:`, ...report].join("\n\n"),
            );
        }
    }
    return report.join("\n");
}

function tabLayer(hidden: boolean, articleVisible: boolean): string {
    if (hidden) return "HIDDEN, DM only";
    return articleVisible
        ? "PLAYER-FACING, players can read it"
        : "not hidden itself, but the article is hidden from players";
}

// ---------------------------------------------------------------------------
// delete_article and restore_article
// ---------------------------------------------------------------------------

export async function deleteArticle(
    lk: LegendKeeperClient,
    index: ResourceIndex,
    input: { resourceId: string; confirmName: string; cascade: boolean },
): Promise<string> {
    const resource = await lk.getResource(input.resourceId);
    if (resource.name.trim().toLowerCase() !== input.confirmName.trim().toLowerCase()) {
        throw new Error(
            `${input.resourceId} is "${resource.name}", not "${input.confirmName}". Nothing was deleted.`,
        );
    }
    const below = index.inTreeOrder(resource.id);
    if (below.length && !input.cascade) {
        throw new Error(
            `"${resource.name}" has ${below.length} article(s) below it (${below.slice(0, 10).map((r) => r.name).join(", ")}` +
                `${below.length > 10 ? ", …" : ""}). Move them first, or pass cascade to delete them with it. Nothing was deleted.`,
        );
    }
    await lk.deleteResource(resource.id, input.cascade);
    return (
        `Deleted "${fullPath(index, resource.id)}" (${resource.id})` +
        (below.length ? ` and the ${below.length} article(s) below it` : "") +
        ". It is in the trash: restore_article with this id brings it back, with everything deleted along with it."
    );
}

export async function restoreArticle(lk: LegendKeeperClient, resourceId: string): Promise<string> {
    const restored = await lk.restoreResource(resourceId);
    return `Restored "${restored.name}" (${restored.id}), with what was deleted along with it.`;
}

// ---------------------------------------------------------------------------

function attempt<T>(fn: () => T, suffix: string, fail?: (why: string) => Error): T {
    try {
        return fn();
    } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        throw fail ? fail(why) : new Error(`${capitalize(why)}. ${suffix}`);
    }
}

/** "Sigil / Lower Ward / The Styx Oarsman": the path with the article's own name. */
function fullPath(index: ResourceIndex, id: string): string {
    const path = index.pathLabel(id);
    const name = index.get(id)?.name ?? id;
    return path === "(root)" ? name : `${path} / ${name}`;
}

function capitalize(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
}
