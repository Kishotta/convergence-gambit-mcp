/**
 * edit_page — block-level edits to one page tab of an existing article.
 *
 * The catch-all write view, for bringing an article that is incomplete or
 * stale in line with newer notes: insert markdown at a place, replace a
 * block, move a block, delete a block. Where markdown can't say what is
 * wanted (an infobox, a layout, a key-value block, an image), an insert or
 * replace takes blocks as JSON instead, in the shape get_page_blocks
 * prints; the API validates them. An inserted JSON block loses its ids, so
 * one copied from a read is written as new, and a secret block inside
 * JSON is counted in the report so it is never written unannounced.
 * Infobox rows are properties, not blocks: see src/wiki/properties.ts. Blocks are named by the ids read_article prints
 * with `blockIds`, and the edit must quote the document version from that
 * read, so it fails rather than overwrite a change made since.
 *
 * Each operation goes to the API's per-block endpoints. Only the blocks
 * named are written: an infobox, a layout or an `unsupported` block
 * elsewhere on the page is never read back and rewritten. The price is
 * that a batch is not atomic. Everything that can be checked is checked
 * before the first write; after that, operations apply in order and stop
 * at the first failure, and the error says what landed.
 *
 * Secrecy is explicit (charter §2: the secret block is the block-level
 * reveal layer), and never inferred from the text:
 *
 * - An insert lands where it is put. Next to or inside a secret block, it
 *   is secret. Anywhere else it is player-facing, unless `secret` is set,
 *   which wraps it in a new secret block.
 * - A replace keeps what the block was. Replacing a secret block (a
 *   template's placeholder secret, say) rewrites its contents and it stays
 *   secret. `secret: true` turns a visible block into a secret one;
 *   `secret: false` on a secret block is a reveal, and is reported as one.
 *
 * Markdown copied from a read can carry the renderer's annotations. Written
 * back they would become content, and a secret block's rendering would
 * become a visible quote holding the secret, so they are refused.
 */

import type { Block, BlockPlacement, LegendKeeperClient, Run } from "../lk/types";
import { composeBlocks, composeRuns } from "./compose";
import type { ResourceIndex } from "./index";
import { BLOCK_MARKER, HIDDEN, SECRET_HEADING, renderBlocks } from "./render";

/**
 * What an insert or replace writes: markdown, or blocks as JSON in the
 * shape get_page_blocks prints, for what markdown can't say (an infobox, a
 * layout, a key-value block, an image already in the asset library).
 * Exactly one of the two.
 */
export type Content = { markdown?: string; blocks?: Block[] };

export type EditOperation =
    | ({ op: "insert"; after?: string; before?: string; parent?: string; secret?: boolean } & Content)
    | ({ op: "replace"; blockId: string; secret?: boolean } & Content)
    | { op: "move"; blockId: string; after?: string; before?: string; parent?: string }
    | { op: "delete"; blockId: string };

export interface EditPageInput {
    resourceId: string;
    documentId: string;
    /** The document version the block ids were read at. */
    version: string;
    operations: EditOperation[];
}

/** A block of the page as it stood before the edit. */
interface Located {
    block: Block;
    /** Ids of the blocks it sits inside, outermost first. */
    ancestors: string[];
    /** Whether one of those is a secret block. */
    inSecret: boolean;
}

/** An operation checked against the page and ready to send. */
type Step =
    | { op: "insert"; blocks: Block[]; at: BlockPlacement; layer: string }
    | { op: "replace"; target: Located; first: Block; rest: Block[]; layer: string }
    | { op: "move"; target: Located; at: BlockPlacement; layer: string }
    | { op: "delete"; target: Located };

const NOTHING_WRITTEN = "Nothing was written.";

/** Applies the operations in order and returns a report of each, in markdown. */
export async function editPage(
    lk: LegendKeeperClient,
    index: ResourceIndex,
    input: EditPageInput,
): Promise<string> {
    const { resourceId, documentId } = input;
    const resource = await lk.getResource(resourceId);
    const doc = resource.documents.find((d) => d.id === documentId);
    if (!doc) {
        throw new Error(
            `Document ${documentId} is not a tab of ${resource.name}. Tabs: ` +
                resource.documents.map((d) => `${d.name} (${d.id})`).join(", ") +
                `. ${NOTHING_WRITTEN}`,
        );
    }
    if (doc.type !== "page" && doc.type !== "blank") {
        throw new Error(`Tab "${doc.name}" is a ${doc.type} document, not a page. ${NOTHING_WRITTEN}`);
    }

    const page = await lk.getDocumentBlocks(resourceId, documentId);
    if (page.version !== input.version) {
        throw new Error(
            `Tab "${doc.name}" has changed since version ${input.version} (it is now ${page.version}). ` +
                `Read it again with read_article and blockIds, then retry. ${NOTHING_WRITTEN}`,
        );
    }

    const found = locate(page.blocks);
    const steps = plan(input.operations, found, propertyIds(page.blocks));

    /** The old content of a block, for the report: what a replace or delete took away. */
    const was = (block: Block) =>
        renderBlocks([block], { audience: "dm", index, concealed: true, leaks: new Map() }) || `(empty ${block.kind})`;

    let version = page.version;
    let writes = 0;
    const insertAll = async (blocks: Block[], at: BlockPlacement): Promise<string[]> => {
        const ids: string[] = [];
        for (const block of blocks) {
            // The first goes where asked; each one after it follows the one before.
            const place = ids.length ? { after: ids[ids.length - 1] } : at;
            const inserted = await lk.insertBlock(resourceId, documentId, block, place, version);
            version = inserted.version;
            writes++;
            ids.push(inserted.id);
        }
        return ids;
    };

    const report: string[] = [];
    for (const [i, step] of steps.entries()) {
        const before = writes;
        try {
            if (step.op === "insert") {
                const ids = await insertAll(step.blocks, step.at);
                report.push(`${i + 1}. Inserted ${ids.map((id) => `⟦${id}⟧`).join(" ")}: ${step.layer}.`);
            } else if (step.op === "replace") {
                const id = step.target.block.id!;
                version = (await lk.replaceBlock(resourceId, documentId, id, step.first, version)).version;
                writes++;
                const ids = await insertAll(step.rest, { after: id });
                report.push(
                    `${i + 1}. Replaced ⟦${id}⟧${ids.length ? `, continuing in ${ids.map((n) => `⟦${n}⟧`).join(" ")}` : ""}: ` +
                        `${step.layer}. It was:\n\n${was(step.target.block)}`,
                );
            } else if (step.op === "move") {
                const id = step.target.block.id!;
                version = (await lk.moveBlock(resourceId, documentId, id, step.at, version)).version;
                writes++;
                const [how, anchor] = Object.entries(step.at).find(([, v]) => v !== undefined)!;
                const where = how === "parent" ? `into ⟦${anchor}⟧ as its last child` : `${how} ⟦${anchor}⟧`;
                report.push(`${i + 1}. Moved ⟦${id}⟧ ${where}: ${step.layer}.`);
            } else {
                const id = step.target.block.id!;
                await lk.deleteBlock(resourceId, documentId, id, version);
                writes++;
                // A delete answers with no body, so the new version takes a read.
                version = (await lk.getDocumentBlocks(resourceId, documentId)).version;
                report.push(`${i + 1}. Deleted ⟦${id}⟧. It was:\n\n${was(step.target.block)}`);
            }
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            if (!writes) throw new Error(`Operation ${i + 1} failed: ${reason}. ${NOTHING_WRITTEN}`);
            const summary = [
                `Operation ${i + 1} of ${steps.length} failed: ${reason}.`,
                writes > before ? "It was partly applied." : "It changed nothing.",
                i ? `Earlier operations (${i}) applied and are reported below.` : "",
                i + 1 < steps.length ? "The ones after it were not attempted." : "",
                "Read the tab again before retrying: its version and block ids have changed.",
            ];
            throw new Error([summary.filter(Boolean).join(" "), ...report].join("\n\n"));
        }
    }
    return report.join("\n\n");
}

/**
 * Checks every operation against the page as it stands and composes its
 * blocks, so that a mistake in the request fails before anything is
 * written. Throws on the first operation that can't work.
 */
function plan(operations: EditOperation[], found: Map<string, Located>, properties: Set<string>): Step[] {
    /** Blocks an earlier operation deletes, and blocks it replaces (whose old children are gone) with what replaces them. */
    const deleted = new Set<string>();
    const replaced = new Map<string, Block>();
    /** Blocks an earlier operation moves: where they and their contents now sit is no longer what `found` says. */
    const moved = new Set<string>();

    return operations.map((operation, i): Step => {
        const fail = (why: string) => new Error(`Operation ${i + 1} (${operation.op}): ${why}. ${NOTHING_WRITTEN}`);

        const resolve = (id: string): Located => {
            const located = found.get(id);
            if (!located && properties.has(id)) {
                throw fail(`${id} is a property of an infobox, not a block; edit it with edit_properties`);
            }
            if (!located) throw fail(`there is no block ${id} in this tab`);
            if (deleted.has(id) || located.ancestors.some((a) => deleted.has(a) || replaced.has(a))) {
                throw fail(`block ${id} is removed by an earlier operation in this call`);
            }
            if (moved.has(id) || located.ancestors.some((a) => moved.has(a))) {
                throw fail(`block ${id} is moved by an earlier operation in this call; do this in a call of its own`);
            }
            return located;
        };

        const compose = (content: Content): Block[] => {
            const given = [content.markdown, content.blocks].filter((c) => c !== undefined);
            if (given.length !== 1) throw fail("give exactly one of `markdown` and `blocks`");
            if (content.blocks) {
                if (!content.blocks.length) throw fail("`blocks` is empty");
                return structuredClone(content.blocks);
            }
            try {
                return composeForWrite(content.markdown!);
            } catch (err) {
                throw fail(err instanceof Error ? err.message : String(err));
            }
        };

        if (operation.op === "delete") {
            const target = resolve(operation.blockId);
            deleted.add(operation.blockId);
            return { op: "delete", target };
        }

        if (operation.op === "move") {
            const target = resolve(operation.blockId);
            const { inSecret, anchor } = placement(operation, resolve, replaced, fail);
            if (anchor === undefined) throw fail("give one of `after`, `before` and `parent`");
            if (anchor === operation.blockId || found.get(anchor)!.ancestors.includes(operation.blockId)) {
                throw fail(`block ${anchor} is the block being moved or inside it`);
            }
            moved.add(operation.blockId);
            // What it holds moves with it, so its layer is decided by where it lands.
            const isSecret = target.block.kind === "secret";
            let layer = layerOf(inSecret || isSecret, false);
            if (isSecret) layer = "SECRET, a secret block, wherever it goes";
            else if (target.inSecret && !inSecret) layer = `REVEALED, it was inside a secret block. Now ${layer}`;
            return {
                op: "move",
                target,
                at: { after: operation.after, before: operation.before, parent: operation.parent },
                layer: layer + containsSecrets("children" in target.block ? ((target.block.children ?? []) as Block[]) : []),
            };
        }

        if (operation.op === "replace") {
            const target = resolve(operation.blockId);
            const blocks = compose(operation);
            const wasSecret = target.block.kind === "secret";
            const wrap = wasSecret ? operation.secret !== false : operation.secret === true && !target.inSecret;
            const [first, ...rest] = wrap ? [secret(blocks)] : blocks;
            replaced.set(operation.blockId, first);
            let layer = layerOf(target.inSecret, wrap);
            if (wasSecret && wrap) layer = "SECRET, still a secret block, with new contents";
            else if (wasSecret && !target.inSecret) layer = `REVEALED, it was a secret block. Now ${layer}`;
            return { op: "replace", target, first, rest, layer: layer + containsSecrets(blocks) };
        }

        const { inSecret } = placement(operation, resolve, replaced, fail);
        // A new block gets new ids: ids copied from another page or block would collide.
        const blocks = compose(operation).map(withoutIds);
        const wrap = operation.secret === true && !inSecret;
        return {
            op: "insert",
            blocks: wrap ? [secret(blocks)] : blocks,
            at: { after: operation.after, before: operation.before, parent: operation.parent },
            layer: layerOf(inSecret, wrap) + containsSecrets(blocks),
        };
    });
}

/** Where an insert or a move puts its blocks, checked, and whether that is inside a secret block. */
function placement(
    at: BlockPlacement,
    resolve: (id: string) => Located,
    replaced: Map<string, Block>,
    fail: (why: string) => Error,
): { inSecret: boolean; anchor?: string } {
    const places = [at.after, at.before, at.parent].filter((id) => id !== undefined);
    if (places.length > 1) throw fail("give at most one of `after`, `before` and `parent`");
    if (at.parent !== undefined) {
        const parent = resolve(at.parent);
        // As an earlier operation in this call leaves it, which may no longer be a secret block.
        const block = replaced.get(at.parent) ?? parent.block;
        if (!("children" in block)) throw fail(`block ${at.parent} is a ${block.kind}, which holds no blocks`);
        return { inSecret: parent.inSecret || block.kind === "secret", anchor: at.parent };
    }
    if (places.length) return { inSecret: resolve(places[0]).inSecret, anchor: places[0] };
    return { inSecret: false };
}

/**
 * Blocks given as JSON can carry secret blocks of their own. Said in the
 * report, so a secret is never written without the call saying so.
 */
function containsSecrets(blocks: Block[]): string {
    let count = 0;
    const walk = (list: Block[]) => {
        for (const block of list) {
            if (block.kind === "secret") count++;
            if ("children" in block && block.children) walk(block.children as Block[]);
        }
    };
    walk(blocks);
    return count ? `; it holds ${count} secret block(s) of its own, which players can't see` : "";
}

/** A deep copy with every `id` removed, the block's own and those of what it holds (properties, rows). */
function withoutIds<T>(value: T): T {
    if (Array.isArray(value)) return value.map(withoutIds) as T;
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).filter(([key]) => key !== "id").map(([key, v]) => [key, withoutIds(v)]),
        ) as T;
    }
    return value;
}

/**
 * Markdown to blocks, refusing the renderer's own annotations, which are
 * not content. Throws a reason without a period, for the caller to frame.
 */
export function composeForWrite(markdown: string): Block[] {
    const blocks = composeBlocks(cleanForWrite(markdown));
    if (!blocks.length) throw new Error("the markdown is empty");
    return blocks;
}

/** One line of markdown to runs, with the same refusals, for a key-value row's value. */
export function composeLineForWrite(markdown: string): Run[] {
    const lines = cleanForWrite(markdown).split(/\n+/);
    // A row value holds runs, not blocks: lines are joined with line breaks.
    return lines.flatMap((line, i) => [...(i ? [{ break: true as const }] : []), ...composeRuns(line)]);
}

function cleanForWrite(markdown: string): string {
    if (markdown.includes(SECRET_HEADING)) {
        throw new Error(
            "the markdown holds a rendered secret block, which would be written as a visible quote; " +
                "pass the secret's text alone, with `secret: true` or a secret block as `parent`",
        );
    }
    if (BLOCK_MARKER.test(markdown)) throw new Error("the markdown holds a ⟦id⟧ line, which is not content");
    // The mark read_article puts after a link players can't follow.
    return markdown.split(` ${HIDDEN}`).join("");
}

/** Which reveal layer written content ends up in, said the same way every time. */
function layerOf(inSecret: boolean, wrapped: boolean): string {
    if (wrapped) return "SECRET, in a new secret block";
    if (inSecret) return "SECRET, inside an existing secret block";
    return "PLAYER-FACING, outside any secret block (players read it once they can see this tab)";
}

function secret(children: Block[]): Block {
    return { kind: "secret", children };
}

/** The ids of every infobox property on the page, to point a stray one at edit_properties. */
function propertyIds(blocks: Block[], ids = new Set<string>()): Set<string> {
    for (const block of blocks) {
        if (block.kind === "infobox") for (const row of block.rows) if (row.id) ids.add(row.id);
        if ("children" in block && block.children) propertyIds(block.children as Block[], ids);
    }
    return ids;
}

/** Every block of the page that has an id, with where it sits. */
function locate(
    blocks: Block[],
    found = new Map<string, Located>(),
    ancestors: string[] = [],
    inSecret = false,
): Map<string, Located> {
    for (const block of blocks) {
        if (block.id) found.set(block.id, { block, ancestors, inSecret });
        if ("children" in block && block.children) {
            locate(
                block.children as Block[],
                found,
                block.id ? [...ancestors, block.id] : ancestors,
                inSecret || block.kind === "secret",
            );
        }
    }
    return found;
}
