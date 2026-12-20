// The MCP Apps views' pages (program design/mcp.md, "Views (MCP Apps)"): one ui:// resource, a
// self-contained page that views/build.ts bundles. Static, the same for everyone, and
// listed only to a person's connection whose client draws views. Moved as they were: the mime, and
// a CSP that lets a view fetch nothing itself (everything comes from its tool's result or the
// host's tools/call).
import openView from "../views/open.html";

const OPEN_VIEW = "ui://githost/open";

/** The MCP Apps page type. */
const VIEW_MIME = "text/html;profile=mcp-app";

/** The view fetches nothing itself. */
const VIEW_META = {
  ui: {
    csp: { connectDomains: [], resourceDomains: [] },
    prefersBorder: false,
  },
} as const;

/** A view as resources/list names it. */
interface ViewResource {
  readonly uri: string;
  readonly name: string;
  readonly title: string;
  readonly mimeType: typeof VIEW_MIME;
  readonly _meta: typeof VIEW_META;
}

interface View extends ViewResource {
  /** The built page. */
  readonly text: string;
}

const view = (
  uri: string,
  name: string,
  title: string,
  text: string,
): View => ({
  uri,
  name,
  title,
  mimeType: VIEW_MIME,
  _meta: VIEW_META,
  text,
});

const VIEWS: readonly View[] = [
  view(OPEN_VIEW, "open", "What's open", openView),
];

/** resources/list's entries: each view without its page. */
function viewResources(): ViewResource[] {
  return VIEWS.map(({ uri, name, title, mimeType, _meta }) => ({
    uri,
    name,
    title,
    mimeType,
    _meta,
  }));
}

/** The view at `uri`, if it is one. */
function viewAt(uri: string): View | undefined {
  return VIEWS.find((v) => v.uri === uri);
}

export type { View, ViewResource };
export { OPEN_VIEW, VIEW_META, VIEW_MIME, viewAt, viewResources };
