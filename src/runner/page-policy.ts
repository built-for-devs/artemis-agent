// What fetch_page may reach in a run that can also read repos. Repo text is untrusted: an
// injected file could ask the model to put repo text in a URL and send it anywhere. So when a
// run has repo.read, fetch_page reaches only the client's own sites (product.sites), and a long
// query string, path or URL (the easiest places to smuggle text) is refused, and a run makes
// at most REPO_RUN_MAX_PAGE_FETCHES fetches.
import { BlockedUrlError } from "./safe-fetch.ts";

/** Longest query string fetch_page sends in a run that can read repos. */
export const REPO_RUN_MAX_QUERY = 200;
/** Longest URL path fetch_page requests in a run that can read repos. */
export const REPO_RUN_MAX_PATH = 200;
/** Longest whole URL fetch_page requests in a run that can read repos. */
export const REPO_RUN_MAX_URL = 300;
/** Most fetch_page calls in one run that can read repos. */
export const REPO_RUN_MAX_PAGE_FETCHES = 20;
/** Longest user agent fetch_page sends in a run that can read repos. */
export const REPO_RUN_MAX_USER_AGENT = 200;

/** Whether host is one of the sites or a subdomain of one. */
export function isOwnSite(host: string, sites: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return sites.some((s) => h === s || h.endsWith(`.${s}`));
}

/** The check fetch_page applies to every URL it requests, redirects included, in a run with repo.read. */
export function repoRunUrlCheck(sites: readonly string[]): (url: URL) => void {
  const own = sites.map((s) => s.toLowerCase());
  return (url) => {
    if (own.length === 0) {
      throw new BlockedUrlError(
        "This job can read your repos, so it may only fetch pages on your own sites, and none are set. Set ARTEMIS_PRODUCT_SITES (product.sites) to your site's domains.",
      );
    }
    if (!isOwnSite(url.hostname, own)) {
      throw new BlockedUrlError(`${url.hostname} is not one of your sites (${own.join(", ")}). A job that can read your repos only fetches pages on your own sites.`);
    }
    if (url.pathname.length > REPO_RUN_MAX_PATH) {
      throw new BlockedUrlError(`The URL path is longer than ${REPO_RUN_MAX_PATH} characters. A job that can read your repos doesn't request long paths.`);
    }
    if (url.href.length > REPO_RUN_MAX_URL) {
      throw new BlockedUrlError(`The URL is longer than ${REPO_RUN_MAX_URL} characters. A job that can read your repos doesn't request long URLs.`);
    }
    if (url.search.length > REPO_RUN_MAX_QUERY) {
      throw new BlockedUrlError(`The query string is longer than ${REPO_RUN_MAX_QUERY} characters. A job that can read your repos doesn't send long query strings.`);
    }
  };
}
