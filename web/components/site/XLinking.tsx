import { DEMO_NODE } from "@/lib/config";
import { repoFile, siteXWalletOf, X_ACCOUNT, X_URL } from "@/lib/site";

const DOC = repoFile("docs/X-LINKING.md");

/**
 * How to link an X account, as blockula.app serves it: the form lives in a node's wallet
 * (`/wallet/x/`), because a passkey is bound to that origin. This page explains the steps and,
 * when the public chain's node is configured (DEMO_NODE), links to its wallet's page.
 */
export function SiteXPage() {
  return (
    <main className="container site-page" data-testid="site-x-page">
      <div className="page-intro">
        <p className="label">On your wallet</p>
        <h1>Link your X account</h1>
        <p className="lead">Show your X handle on your Blockula account and your .boo names. You prove it with one public post, and you can take it away again.</p>
        {DEMO_NODE && (
          <a className="btn btn-primary" href={siteXWalletOf(DEMO_NODE)} data-testid="site-x-demo-wallet">
            Open it in the public chain&apos;s wallet <span className="mono" aria-hidden="true">→</span>
          </a>
        )}
      </div>

      <div className="site-cols">
        <section className="panel stack">
          <p className="label">How it works</p>
          <ol className="site-steps">
            <li>
              In a node&apos;s wallet, open <strong>Link X</strong> (or go to <code>/x</code>).
            </li>
            <li>Type your handle. The page shows a short post with your code, and a button that opens X with it filled in.</li>
            <li>Post it from that handle, as it is.</li>
            <li>Paste the post&apos;s link, preview, and sign. It costs only the fee and moves no FANG.</li>
          </ol>
          <p>
            Your account&apos;s page then shows <code>x · @handle</code> and a link to the proof post. Anyone can check it: the post must be by that handle and contain the code. Link another handle to replace it, or unlink on the same page.
          </p>
        </section>

        <section className="panel stack">
          <p className="label">Where to do it</p>
          <p>blockula.app is the project&apos;s site, and it holds no wallet. Linking is signed by an owner key in the wallet a node serves, so your passkey stays on the origin where you made it.</p>
          {DEMO_NODE ? (
            <p>
              On Blockula&apos;s public chain, that&apos;s <a href={siteXWalletOf(DEMO_NODE)}>Link X in its wallet</a>. On a friend&apos;s chain, open that node&apos;s wallet and go to <code>/x</code>.
            </p>
          ) : (
            <p>
              On a friend&apos;s chain, open that node&apos;s wallet and go to <code>/x</code>.
            </p>
          )}
          <p>
            The project&apos;s only X account is{" "}
            <a href={X_URL} rel="me">
              @{X_ACCOUNT}
            </a>
            . A linked handle is not an endorsement.
          </p>
        </section>
      </div>

      <p className="hint">
        The full write-up is in <a className="src" href={DOC}>docs/X-LINKING.md ↗</a>
      </p>
    </main>
  );
}
