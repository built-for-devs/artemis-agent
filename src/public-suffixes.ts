// A small built-in list of shared hosts and multi-part public suffixes. product.sites lets a
// repo-reading run fetch a domain and every subdomain of it, so a site must be the client's own
// domain, never a suffix that strangers can register under (anyone can deploy to *.vercel.app).
// Not the full Public Suffix List: the common hosting platforms and country second levels.

const SHARED_HOSTS = [
  "vercel.app", "now.sh", "netlify.app", "netlify.com", "github.io", "githubusercontent.com", "gitlab.io",
  "pages.dev", "workers.dev", "herokuapp.com", "herokussl.com", "fly.dev", "onrender.com", "render.com",
  "azurewebsites.net", "azurestaticapps.net", "cloudapp.net", "cloudfront.net", "amazonaws.com",
  "s3.amazonaws.com", "elasticbeanstalk.com", "appspot.com", "web.app", "firebaseapp.com", "run.app",
  "railway.app", "up.railway.app", "amplifyapp.com", "webflow.io", "framer.app", "framer.website",
  "notion.site", "blogspot.com", "wordpress.com", "wpengine.com", "squarespace.com", "wixsite.com",
  "myshopify.com", "glitch.me", "replit.app", "repl.co", "surge.sh", "deno.dev", "supabase.co",
  "ngrok.io", "ngrok-free.app", "trycloudflare.com", "readthedocs.io", "gitbook.io", "substack.com",
  "medium.com", "digitaloceanspaces.com", "ondigitalocean.app", "translate.goog",
];

const COUNTRY_SECOND_LEVELS = [
  "co.uk", "org.uk", "me.uk", "ltd.uk", "plc.uk", "ac.uk", "gov.uk", "net.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au", "id.au",
  "co.nz", "net.nz", "org.nz", "govt.nz", "ac.nz",
  "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp",
  "com.br", "net.br", "org.br", "gov.br",
  "com.cn", "net.cn", "org.cn", "gov.cn",
  "com.mx", "org.mx", "gob.mx",
  "co.in", "net.in", "org.in", "gov.in", "ac.in",
  "co.za", "org.za", "gov.za",
  "com.sg", "edu.sg", "gov.sg",
  "co.kr", "or.kr", "go.kr",
  "com.tw", "org.tw", "gov.tw",
  "com.hk", "org.hk", "gov.hk",
  "com.ar", "com.co", "com.tr", "com.my", "com.ph", "com.pk", "com.vn", "com.ua", "com.pl", "com.es",
  "co.il", "co.id", "co.th", "or.th", "ac.th", "com.eg", "com.sa", "com.ng", "co.ke",
];

const PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([...SHARED_HOSTS, ...COUNTRY_SECOND_LEVELS]);

/** Whether domain is a shared host or a public suffix rather than someone's own domain. */
export function isPublicSuffix(domain: string): boolean {
  return PUBLIC_SUFFIXES.has(domain.toLowerCase().replace(/\.$/, ""));
}
