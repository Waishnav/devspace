import { Check, Copy, Terminal } from "lucide-react";
import { useState } from "react";
import { MCP_BASE_URL } from "../lib/api.ts";

type HostTab = "chatgpt" | "gemini" | "claude";

export function McpConnectCard() {
  const [copied, setCopied] = useState(false);
  const [activeTab, setActiveTab] = useState<HostTab>("chatgpt");
  const mcpUrl = `${MCP_BASE_URL.replace(/\/$/, "")}/mcp`;

  const handleCopy = async () => {
    await navigator.clipboard.writeText(mcpUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Terminal className="h-4 w-4 text-emerald-400" />
          <h2 className="text-sm font-semibold text-zinc-100">Connect General-Purpose AI Host (Remote MCP)</h2>
        </div>
        <span className="rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
          OAuth 2.1 + DCR
        </span>
      </div>

      <div className="mt-3 flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-200">
        <span className="flex-1 truncate">{mcpUrl}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-md bg-zinc-800 px-2.5 py-1 text-xs font-sans text-zinc-200 hover:bg-zinc-700"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>

      <div className="mt-4 flex gap-2 border-b border-zinc-800 pb-2 text-xs">
        {(["chatgpt", "gemini", "claude"] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => setActiveTab(tab)}
            className={`rounded-md px-3 py-1 font-medium capitalize transition ${
              activeTab === tab
                ? "bg-zinc-100 text-zinc-950"
                : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            }`}
          >
            {tab}
          </button>
        ))}
      </div>

      <div className="mt-3 text-xs leading-relaxed text-zinc-400">
        {activeTab === "chatgpt" && (
          <ol className="list-decimal space-y-1 pl-4">
            <li>Open ChatGPT Settings → Apps &amp; Connectors → Create Connector.</li>
            <li>Paste the MCP endpoint URL above (use a Cloudflare Tunnel or deployed Workers URL).</li>
            <li>Select OAuth authentication — ChatGPT auto-discovers Better Auth OAuth 2.1 metadata.</li>
          </ol>
        )}
        {activeTab === "gemini" && (
          <ol className="list-decimal space-y-1 pl-4">
            <li>Add a Remote Streamable HTTP MCP server pointing to the URL above.</li>
            <li>Sign in with GitHub via OAuth 2.1 or pass <code className="text-zinc-200">Authorization: Bearer &lt;DEVSPACE_DEV_TOKEN&gt;</code> for local testing.</li>
            <li>Ask Gemini: <code className="text-zinc-200">"Open my repo in DevSpace and run devspace-setup"</code>.</li>
          </ol>
        )}
        {activeTab === "claude" && (
          <ol className="list-decimal space-y-1 pl-4">
            <li>Open Claude Settings → Connectors → Add custom connector.</li>
            <li>Paste the MCP URL above and authorize with GitHub.</li>
            <li>Claude receives the 5 Edge VFS tools + CI verification loop automatically.</li>
          </ol>
        )}
      </div>
    </section>
  );
}
