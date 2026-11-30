import i18n, { useTranslation } from "@/i18n";
import type { NumberCheck } from "../../types";
import { citationLabel, evidencePresentation, evidenceTitle, sourceIdentityLabel } from "../../chat/evidence";
import { memoryReadForEvidence } from "../../chat/memoryActivity";
import { checkFor, looksLikeNumber } from "../../chat/numberChecks";
import { evidenceLinkStarts } from "../../chat/evidenceLinkOrder";
import { keepNumberParticles } from "../../chat/keepParticles";
import { evidenceLinkAliases } from "../../chat/evidenceLinkAliases";
import { CitationChip, UnavailableCitation, UnlinkedFigure } from "../chat/CitationChip";
import { replayWarning } from "../chat/FigureWarnings";
import { NumberChip, PendingNumber } from "../chat/NumberChip";
import { useTurn } from "../chat/TurnProvider";
import { useOpen, useOpenProps } from "../navigation/Open";
import { isMacPlatform } from "../../lib/platform";
import type { ChatDestination } from "../../chat/navigation";
import { decodedWorkspaceLink, workspaceLinksPlugin, WORKSPACE_LINK_PROTOCOL } from "../../lib/workspaceFileLink";
import { cn } from "@/lib/utils";
import { parseCredentialFreeHttpUrl } from "@/lib/credentialFreeUrl";
import { LENS_LINK_PROTOCOL, lensLinkRecordId } from "@/lib/lensLink";
import { cjk } from "@streamdown/cjk";
import type { CodeHighlighterPlugin } from "@streamdown/code";
import type { MathPlugin } from "@streamdown/math";
import type { DiagramPlugin } from "@streamdown/mermaid";
import type { ComponentProps, ReactNode } from "react";
import { createContext, isValidElement, memo, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { Block, Streamdown, defaultComponents, defaultRehypePlugins, defaultUrlTransform, parseMarkdownIntoBlocks, type BlockProps, type StreamdownTranslations } from "streamdown";
import { WorkspaceImage } from "../workspace/WorkspaceImage";
import { useArtifactReadLinks } from "../chat/ArtifactReadLinks";
import { useConversationScroll } from "./conversation";

const t = i18n.getFixedT(null, "chat");

/** Per block of text, not per answer: a segment's own number checks and whether it still streams. */
type TextBlock = {
  /** Rust's checks of this text's number links (finance-show-the-math.md). */
  numberChecks?: NumberCheck[];
  /** While the answer streams, number links are pending: no popover yet. */
  streaming?: boolean;
};
const TextBlockContext = createContext<TextBlock>({});

/**
 * Which of the answer's evidence links a rendered link is, so it reads the
 * check Rust made for that occurrence (`link_index`). Streamdown renders the
 * text as separate Markdown blocks: per text, the number of evidence links
 * before each block; per block, its first link's index and where each starts.
 */
const LinkBasesContext = createContext<readonly number[] | null>(null);
const BlockLinksContext = createContext<{ base: number; starts: readonly number[] } | null>(null);

function AnswerBlock(props: BlockProps) {
  const base = useContext(LinkBasesContext)?.[props.index];
  const content = props.content;
  const links = useMemo(() => base === undefined ? null : { base, starts: evidenceLinkStarts(content) }, [base, content]);
  return <BlockLinksContext.Provider value={links}><Block {...props} /></BlockLinksContext.Provider>;
}

/** The evidence links before each block of this text, as Streamdown splits it. */
function linkBases(text: string) {
  let count = 0;
  return parseMarkdownIntoBlocks(text).map((block) => {
    const base = count;
    count += evidenceLinkStarts(block).length;
    return base;
  });
}

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return "";
}

type MarkdownLinkProps = ComponentProps<"a"> & { node?: { position?: { start: { offset?: number } } } };

const DefaultMarkdownImage = defaultComponents.img;
function LoupistMarkdownImage(props: ComponentProps<typeof DefaultMarkdownImage>) {
  const path = typeof props.src === "string" ? decodedWorkspaceLink(props.src) : null;
  return path ? <WorkspaceImage path={path} alt={props.alt ?? ""} /> : <DefaultMarkdownImage {...props} />;
}

function EvidenceLink({ href, start, children }: { href: string; start?: number; children?: ReactNode }) {
  useTranslation("chat");
  const turn = useTurn();
  const artifactLinks = useArtifactReadLinks();
  const { numberChecks, streaming } = useContext(TextBlockContext);
  const block = useContext(BlockLinksContext);
  const evidenceRefs = turn?.evidenceRefs ?? [];
  const evidenceId = href.slice("#evidence-".length);
  const evidence = evidenceRefs.find(ref => ref.id === evidenceId);
  // Rust identifies checks by the link's occurrence, evidence id and printed text.
  const linkText = nodeText(children).trim();
  const ordinal = start === undefined || !block ? -1 : block.starts.indexOf(start);
  const check = checkFor(numberChecks, block && ordinal >= 0 ? block.base + ordinal : undefined, evidenceId, linkText);
  if (!evidence) {
    const artifactId = artifactLinks.get(href);
    const reason = check?.comparisonReplay?.reason === "evidence_unavailable" ? replayWarning(check) : undefined;
    return artifactId ? <ProseLink to={{ kind: "artifact-link", artifactId }} title={nodeText(children)}>{children}</ProseLink>
      : check?.status === "unlinked" ? <UnlinkedFigure>{children}</UnlinkedFigure>
      : <UnavailableCitation reason={reason}>{children}</UnavailableCitation>;
  }
  if (check) return <NumberChip check={check} checks={numberChecks} evidence={evidence} evidenceRefs={evidenceRefs} asOf={turn?.asOf}>{children}</NumberChip>;
  if (streaming && looksLikeNumber(linkText)) return <PendingNumber>{children}</PendingNumber>;
  const read = memoryReadForEvidence(evidence, turn?.memoryRefs);
  const label = citationLabel(evidence, evidenceRefs, read?.title);
  // A bare integer can be a measured value, a year or a reference label. Never
  // replace answer text with the source ordinal when no number check identifies it.
  const accessibleLabel = linkText && !label.toLocaleLowerCase().includes(linkText.toLocaleLowerCase()) ? `${linkText} · ${label}` : label;
  return <CitationChip evidence={evidence} label={accessibleLabel} title={evidenceTitle(evidence)} source={sourceIdentityLabel(evidence) || evidencePresentation(evidence).label}
    to={{ kind: "evidence", evidence }}>{children}</CitationChip>;
}

/** A prose link: the underline is its affordance, so it carries no icon. */
function ProseLink({ to, className, title, children }: { to: ChatDestination; className?: string; title?: string; children?: ReactNode }) {
  useTranslation("chat");
  const conversation = useConversationScroll();
  const link = useOpenProps(to);
  if (!link.available) return <span className={className}>{children}</span>;
  const hint = to.kind !== "link" ? title : link.opensInBrowser
    ? i18n.t("common:externalLink.opensInBrowser")
    : t("messageResponse.opensBesideChat", { modifier: isMacPlatform() ? "⌘" : "Ctrl" });
  return <button type="button" role="link" className={cn(to.kind === "lens" ? "loupist-lens-link" : "loupist-external-link", className)} data-streamdown="link"
    title={link.failed ? t("messageResponse.couldNotOpenThisLink") : hint} {...link.props}
    onClick={(event) => {
      conversation?.holdScrollPosition();
      link.props.onClick?.(event);
    }}>
    {children}
    {link.failed ? <span className="sr-only" role="alert">{t("messageResponse.couldNotOpenThisLinkAlert")}</span> : null}
  </button>;
}

function LoupistMarkdownLink({
  children,
  className,
  href,
  node,
  rel: _rel,
  target: _target,
  ...anchorProps
}: MarkdownLinkProps) {
  useTranslation("chat");
  if (href?.startsWith("#evidence-")) return <EvidenceLink href={href} start={node?.position?.start.offset}>{children}</EvidenceLink>;

  if (href?.startsWith("#")) {
    return (
      <a
        {...anchorProps}
        className={className}
        data-streamdown="link"
        href={href}
      >
        {children}
      </a>
    );
  }

  const lensRecordId = href ? lensLinkRecordId(href) : null;
  if (lensRecordId) return <ProseLink to={{ kind: "lens", recordId: lensRecordId }} className={className} title={t("messageResponse.openLinkedLens")}>{children}</ProseLink>;

  const localPath = href ? decodedWorkspaceLink(href) : null;
  if (localPath) return <ProseLink to={{ kind: "file", path: localPath }} className={className} title={t("messageResponse.openFile", { localPath })}>{children}</ProseLink>;

  const externalUrl = href && /^https?:\/\//i.test(href) ? (parseCredentialFreeHttpUrl(href)?.href ?? null) : null;
  if (!externalUrl) {
    return (
      <span
        className={cn("loupist-blocked-link", className)}
        data-streamdown="link"
        title={t("messageResponse.thisLinkTypeCannotBeOpened")}
      >
        {children}
        <span className="sr-only">{t("messageResponse.unsupportedLink")}</span>
      </span>
    );
  }
  return <ProseLink to={{ kind: "link", url: externalUrl }} className={className}>{children}</ProseLink>;
}

export type MessageResponseProps = Omit<
  ComponentProps<typeof Streamdown>,
  "plugins"
> & {
  /** Rust's checks of this text's number links; links without one stay numbered citations. */
  numberChecks?: NumberCheck[];
  /** Relative file links resolve inside this workspace; without it they are not links. */
  workspacePath?: string;
  workspaceBasePath?: string;
  mermaidPlugin?: DiagramPlugin;
  /**
   * While a reply streams, and until the diagram renderer is ready, a Mermaid
   * fence is a 240 px ruled frame instead of code, so the diagram renders into
   * the space it held and nothing below it moves (DIRECTION 5.9).
   */
  holdDiagrams?: boolean;
};

/** The frame a Mermaid diagram renders into once the reply settles. */
function PendingDiagram() {
  return <div className="message-diagram-pending" data-streamdown="mermaid-pending" aria-hidden="true"><i /><i /><i /><i /></div>;
}
const DIAGRAM_HOLD = [{ language: "mermaid", component: PendingDiagram }];

type LoadedPlugins = { code?: CodeHighlighterPlugin; math?: MathPlugin };

// One store for every answer: a plugin loads once, and an instance that mounts
// after it renders highlighted on its first paint instead of after a swap.
const pluginStore = {
  loaded: {} as LoadedPlugins,
  listeners: new Set<() => void>(),
  loading: { code: undefined as Promise<void> | undefined, math: undefined as Promise<void> | undefined },
  subscribe(listener: () => void) {
    pluginStore.listeners.add(listener);
    return () => { pluginStore.listeners.delete(listener); };
  },
  snapshot: () => pluginStore.loaded,
  set(next: LoadedPlugins) {
    pluginStore.loaded = { ...pluginStore.loaded, ...next };
    for (const listener of pluginStore.listeners) listener();
  },
  load(kind: keyof LoadedPlugins) {
    if (pluginStore.loaded[kind] || pluginStore.loading[kind]) return;
    const request = kind === "code"
      ? import("@streamdown/code").then(({ code }) => pluginStore.set({ code }))
      : Promise.all([import("@streamdown/math"), import("katex/dist/katex.min.css")]).then(([{ math }]) => pluginStore.set({ math }));
    pluginStore.loading[kind] = request.catch(() => { pluginStore.loading[kind] = undefined; });
  },
};

function useContentPlugins(text: string) {
  useTranslation("chat");
  const requiresCode = /^[\t ]*(?:`{3,}|~{3,})/mu.test(text);
  // Streamdown's current default uses $$; ordinary currency stays ordinary text.
  const requiresMath = /(?<!\\)\$\$[\s\S]+?(?<!\\)\$\$/u.test(text);
  const loaded = useSyncExternalStore(pluginStore.subscribe, pluginStore.snapshot, pluginStore.snapshot);

  useEffect(() => { if (requiresCode) pluginStore.load("code"); }, [requiresCode]);
  useEffect(() => { if (requiresMath) pluginStore.load("math"); }, [requiresMath]);

  const codePlugin = requiresCode ? loaded.code : undefined;
  const mathPlugin = requiresMath ? loaded.math : undefined;
  return useMemo(() => ({
    cjk,
    ...(codePlugin ? { code: codePlugin } : {}),
    ...(mathPlugin ? { math: mathPlugin } : {}),
  }), [codePlugin, mathPlugin]);
}
const disabledLinkSafety = { enabled: false } as const;

/**
 * Streamdown's link hardening with its rules unchanged, except that a refused
 * link keeps only its text: never a "[blocked]" marker inside an answer.
 */
const quietHarden = (() => {
  const harden = defaultRehypePlugins.harden;
  return Array.isArray(harden) ? [harden[0], { ...harden[1], linkBlockPolicy: "text-only" }] as typeof harden : harden;
})();

export const MessageResponse = memo(
  ({
    className,
    components,
    children,
    linkSafety,
    translations,
    numberChecks,
    workspacePath,
    workspaceBasePath,
    mermaidPlugin,
    holdDiagrams = false,
    ...props
  }: MessageResponseProps) => {
    const { t: translate } = useTranslation("chat");
    const hasLinkAction = useOpen() !== null;
    const hasFileAction = hasLinkAction && workspacePath !== undefined;
    const contentPlugins = useContentPlugins(typeof children === "string" ? children : "");
    const rehypePlugins = useMemo(() => {
      // A Korean particle stays on the line of the number it follows.
      if (!hasLinkAction) return [defaultRehypePlugins.raw, evidenceLinkAliases, defaultRehypePlugins.sanitize, quietHarden, keepNumberParticles];
      const sanitizer = defaultRehypePlugins.sanitize;
      // Normalize Windows drive links before the sanitizer treats the drive as
      // an unsupported protocol. Keep every default rule, extending only href;
      // the URL transform and link component validate the relative path again.
      const fileSanitizer: typeof sanitizer = Array.isArray(sanitizer) ? [sanitizer[0], {
        ...sanitizer[1],
        protocols: { ...sanitizer[1]?.protocols,
          href: [...(sanitizer[1]?.protocols?.href ?? []), ...(hasFileAction ? [WORKSPACE_LINK_PROTOCOL] : []), ...(hasLinkAction ? [LENS_LINK_PROTOCOL] : [])],
          src: [...(sanitizer[1]?.protocols?.src ?? []), ...(hasFileAction ? [WORKSPACE_LINK_PROTOCOL] : [])],
        },
      }] : sanitizer;
      // Streamdown's processor cache keys plugins by their name and options.
      // Explicit options keep each Loupist and relative Markdown base separate.
      const fileLinks: typeof sanitizer = [workspaceLinksPlugin, { rootPath: workspacePath, basePath: workspaceBasePath }];
      return [defaultRehypePlugins.raw, evidenceLinkAliases, ...(hasFileAction ? [fileLinks] : []), fileSanitizer, quietHarden, keepNumberParticles];
    }, [hasFileAction, hasLinkAction, workspacePath, workspaceBasePath]);
    const fileUrlTransform = useMemo(() => hasLinkAction ? ((url: string, key: string, node: Parameters<typeof defaultUrlTransform>[2]) =>
      ((key === "href" && ((hasFileAction && decodedWorkspaceLink(url)) || lensLinkRecordId(url))) || (key === "src" && hasFileAction && decodedWorkspaceLink(url)))
        ? url : defaultUrlTransform(url, key, node)) : undefined, [hasFileAction, hasLinkAction]);
    // Links read their actions and evidence from context, so retained blocks never
    // see a new component and a focused citation is never replaced.
    const resolvedComponents = useMemo(() => hasLinkAction ? { ...components, a: LoupistMarkdownLink, ...(hasFileAction ? { img: LoupistMarkdownImage } : {}) } : components, [components, hasLinkAction, hasFileAction]);
    const streamdownPlugins = useMemo(
      () =>
        holdDiagrams
          ? { ...contentPlugins, renderers: DIAGRAM_HOLD }
          : mermaidPlugin
          ? { ...contentPlugins, mermaid: mermaidPlugin }
          : contentPlugins,
      [contentPlugins, mermaidPlugin, holdDiagrams],
    );
    const controlTranslations = useMemo<Partial<StreamdownTranslations>>(() => ({
      close: translate("messageResponse.streamdown.close"),
      copied: translate("messageResponse.streamdown.copied"),
      copyCode: translate("messageResponse.streamdown.copyCode"),
      copyLink: translate("messageResponse.streamdown.copyLink"),
      copyTable: translate("messageResponse.streamdown.copyTable"),
      copyTableAsCsv: translate("messageResponse.streamdown.copyTableAsCsv"),
      copyTableAsMarkdown: translate("messageResponse.streamdown.copyTableAsMarkdown"),
      copyTableAsTsv: translate("messageResponse.streamdown.copyTableAsTsv"),
      downloadDiagram: translate("messageResponse.streamdown.downloadDiagram"),
      downloadDiagramAsMmd: translate("messageResponse.streamdown.downloadDiagramAsMmd"),
      downloadDiagramAsPng: translate("messageResponse.streamdown.downloadDiagramAsPng"),
      downloadDiagramAsSvg: translate("messageResponse.streamdown.downloadDiagramAsSvg"),
      downloadFile: translate("messageResponse.streamdown.downloadFile"),
      downloadImage: translate("messageResponse.streamdown.downloadImage"),
      downloadTable: translate("messageResponse.streamdown.downloadTable"),
      downloadTableAsCsv: translate("messageResponse.streamdown.downloadTableAsCsv"),
      downloadTableAsMarkdown: translate("messageResponse.streamdown.downloadTableAsMarkdown"),
      exitFullscreen: translate("messageResponse.streamdown.exitFullscreen"),
      externalLinkWarning: translate("messageResponse.streamdown.externalLinkWarning"),
      imageNotAvailable: translate("messageResponse.streamdown.imageNotAvailable"),
      mermaidFormatMmd: translate("messageResponse.streamdown.mermaidFormatMmd"),
      mermaidFormatPng: translate("messageResponse.streamdown.mermaidFormatPng"),
      mermaidFormatSvg: translate("messageResponse.streamdown.mermaidFormatSvg"),
      openExternalLink: translate("messageResponse.streamdown.openExternalLink"),
      openLink: translate("messageResponse.streamdown.openLink"),
      tableFormatCsv: translate("messageResponse.streamdown.tableFormatCsv"),
      tableFormatMarkdown: translate("messageResponse.streamdown.tableFormatMarkdown"),
      tableFormatTsv: translate("messageResponse.streamdown.tableFormatTsv"),
      viewFullscreen: translate("messageResponse.streamdown.viewFullscreen"),
      ...translations,
    }), [translate, translations]);

    const streaming = Boolean(props.isAnimating);
    const textBlock = useMemo(() => ({ numberChecks, streaming }), [numberChecks, streaming]);
    // Only checked text needs its links counted: while an answer streams it has no checks.
    const checked = Boolean(numberChecks?.length);
    const text = typeof children === "string" ? children : "";
    // Static mode renders the text as one Markdown tree; otherwise each block places its own links.
    const whole = props.mode === "static";
    const bases = useMemo(() => checked && !whole ? linkBases(text) : null, [checked, whole, text]);
    const wholeLinks = useMemo(() => checked && whole ? { base: 0, starts: evidenceLinkStarts(text) } : null, [checked, whole, text]);
    return (
      <TextBlockContext.Provider value={textBlock}>
      <LinkBasesContext.Provider value={bases}>
      <BlockLinksContext.Provider value={wholeLinks}>
      <Streamdown
        key={`${workspacePath ?? ""}:${workspaceBasePath ?? ""}`}
        className={cn(
          "w-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
          className,
        )}
        components={resolvedComponents}
        translations={controlTranslations}
        rehypePlugins={rehypePlugins}
        urlTransform={fileUrlTransform}
        linkSafety={hasLinkAction ? disabledLinkSafety : linkSafety}
        plugins={streamdownPlugins}
        BlockComponent={AnswerBlock}
        {...props}
      >
        {children}
      </Streamdown>
      </BlockLinksContext.Provider>
      </LinkBasesContext.Provider>
      </TextBlockContext.Provider>
    );
  },
);

MessageResponse.displayName = "MessageResponse";
