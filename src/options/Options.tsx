import { useEffect, useState } from "react";
import { toast } from "sonner";
import { BoxIcon, CheckCircle2Icon, ChevronRightIcon, Loader2Icon, PlugZapIcon, SaveIcon, Trash2Icon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { deleteSandbox, describeSandboxError, makeDockerClient } from "@/sandbox/docker";
import { sharedStore } from "@/sandbox/session";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { describeError, listModels, type ModelInfo } from "@/lib/anthropic";
import { DEFAULT_SETTINGS, loadSettings, normalizeBaseUrl, originRuleStatus, saveSettings, type Effort, type Settings } from "@/lib/settings";
import prompts from "@/prompts/prompts.json";

const EFFORTS: { value: Effort; label: string }[] = [
  { value: "default", label: "Server default (don't send)" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

function Field({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function ToggleRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="grid gap-0.5">
        <span className="text-sm font-medium">{label}</span>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
      </div>
      <Switch checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

export function Options() {
  const [form, setForm] = useState<Settings>(DEFAULT_SETTINGS);
  const [loaded, setLoaded] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [testing, setTesting] = useState(false);
  const [origin, setOrigin] = useState<string | null>(null);
  const [dockerStatus, setDockerStatus] = useState<string | null>(null);
  const [dockerBusy, setDockerBusy] = useState(false);
  const [sharedName, setSharedName] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  useEffect(() => {
    loadSettings().then((s) => {
      setForm(s);
      setLoaded(true);
    });
    originRuleStatus().then(setOrigin);
    sharedStore.load().then(setSharedName);
  }, []);

  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setForm((f) => ({ ...f, [k]: v }));

  async function save() {
    try {
      normalizeBaseUrl(form.baseUrl);
    } catch (e) {
      return toast.error(describeError(e));
    }
    const saved = await saveSettings(form);
    setForm(saved);
    setOrigin(await originRuleStatus());
    toast.success("Settings saved");
  }

  async function test() {
    if (!form.apiKey) return toast.error("Enter an API key first.");
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(form.baseUrl);
    } catch (e) {
      return toast.error(describeError(e));
    }
    setTesting(true);
    try {
      // The Origin rule must exist before calling a custom server that checks Origin.
      await saveSettings({ ...form, baseUrl });
      setOrigin(await originRuleStatus());
      const list = await listModels({ apiKey: form.apiKey, baseUrl });
      setModels(list);
      toast.success(`Connected: ${list.length} models available`);
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setTesting(false);
    }
  }

  async function testDocker() {
    if (!form.dockerId || !form.dockerPat) return toast.error("Enter your Docker ID and access token first.");
    setDockerBusy(true);
    setDockerStatus(null);
    let client: ReturnType<typeof makeDockerClient> | null = null;
    try {
      client = makeDockerClient(form);
      const page = await client.list({ pageSize: 50 });
      const n = page.items.length;
      setDockerStatus(`Connected. ${n === 0 ? "No sandboxes yet" : `${n}${page.nextPageToken ? "+" : ""} sandbox${n === 1 ? "" : "es"} on this account`}.`);
      toast.success("Docker Sandboxes access works");
    } catch (e) {
      setDockerStatus(describeSandboxError(e));
      toast.error(describeSandboxError(e));
    } finally {
      await client?.close().catch(() => {});
      setDockerBusy(false);
    }
  }

  async function deleteShared() {
    if (!sharedName) return;
    setDockerBusy(true);
    try {
      await deleteSandbox(makeDockerClient(form), sharedName);
      await sharedStore.save(null);
      setSharedName(null);
      toast.success("Shared sandbox deleted");
    } catch (e) {
      toast.error(describeSandboxError(e));
    } finally {
      setDockerBusy(false);
    }
  }

  if (!loaded) return null;
  const modelChoices = models.length ? models : [{ id: form.model, name: form.model }];

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-6">
      <div className="flex items-center gap-3">
        <img src="/icons/48.png" alt="" className="size-10" />
        <div>
          <h1 className="text-xl font-semibold">Waypoint settings</h1>
          <p className="text-sm text-muted-foreground">Stored only in this browser. Prompts loaded from {(prompts as { source: string }).source}.</p>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Connection</CardTitle>
          <CardDescription>An Anthropic API key, or any server that speaks the Anthropic Messages API.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <Field label="API key" htmlFor="key">
            <Input id="key" type="password" autoComplete="off" placeholder="sk-ant-…" value={form.apiKey} onChange={(e) => set("apiKey", e.target.value.trim())} />
          </Field>
          <Field label="Base URL" htmlFor="base" hint="Leave blank for https://api.anthropic.com. A custom server receives your key and everything the agent sends, including page contents.">
            <Input id="base" type="url" placeholder="https://api.anthropic.com" value={form.baseUrl} onChange={(e) => set("baseUrl", e.target.value)} />
          </Field>
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" onClick={test} disabled={testing}>
              {testing ? <Loader2Icon className="animate-spin" /> : <PlugZapIcon />} Test connection
            </Button>
            {models.length > 0 && (
              <span className="flex items-center gap-1 text-sm text-muted-foreground">
                <CheckCircle2Icon className="size-4 text-green-600" /> {models.length} models
              </span>
            )}
          </div>
          {form.baseUrl && (
            <p className="text-xs text-muted-foreground">
              Origin header for this server: {origin ? <code>{origin}</code> : "not set yet (saved with Settings)"}
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Model</CardTitle>
          <CardDescription>Model IDs are sent exactly as your server lists them. Run Test connection to fill this list.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <Field label="Default model">
            <Select value={form.model} onValueChange={(v) => v && set("model", v as string)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {modelChoices.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {m.name !== m.id ? `${m.name} (${m.id})` : m.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Effort">
              <Select value={form.effort} onValueChange={(v) => v && set("effort", v as Effort)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {EFFORTS.map((e) => (
                    <SelectItem key={e.value} value={e.value}>
                      {e.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Max output tokens" htmlFor="maxtok">
              <Input id="maxtok" type="number" min={1024} step={1024} value={form.maxTokens} onChange={(e) => set("maxTokens", Math.max(1024, Number(e.target.value) || 1024))} />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Request size limit (MB)" htmlFor="ctxlimit" hint="Your server's limit (HTTP 413 above it). Chats are compacted into a summary at 80% of it.">
              <Input id="ctxlimit" type="number" min={0.5} step={0.5} value={form.contextLimitMB} onChange={(e) => set("contextLimitMB", Math.max(0.5, Number(e.target.value) || 3))} />
            </Field>
            <Field label="Message history" htmlFor="inhist" hint="Sent messages the Up arrow can bring back.">
              <Input id="inhist" type="number" min={0} max={1000} step={10} value={form.inputHistorySize} onChange={(e) => set("inputHistorySize", Math.min(1000, Math.max(0, Math.round(Number(e.target.value) || 0))))} />
            </Field>
          </div>
          <Field label="Viewing sandbox images" hint="With a helper, a separate model call looks at each image and the agent gets a detailed description, which keeps chats small. The agent can still ask to see an image directly when it must.">
            <Select value={form.imageViewing} onValueChange={(v) => v && set("imageViewing", v as Settings["imageViewing"])}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="helper">Describe with a helper (smaller chats)</SelectItem>
                <SelectItem value="direct">Show images to the agent directly</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Web search" hint="Anthropic's server-side web_search tool. Auto: on with Anthropic's API, off for custom servers (some reject it).">
            <Select value={form.webSearch} onValueChange={(v) => v && set("webSearch", v as Settings["webSearch"])}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">Auto</SelectItem>
                <SelectItem value="on">On</SelectItem>
                <SelectItem value="off">Off</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <ToggleRow
            label="Adaptive thinking"
            hint="Sends thinking: adaptive (with summaries shown in the chat). Turn off for servers or models that reject it."
            checked={form.thinking}
            onChange={(v) => set("thinking", v)}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BoxIcon className="size-4" /> Docker sandboxes
          </CardTitle>
          <CardDescription>
            Give the agent an isolated cloud Linux machine to write, test and run scripts. Uses Docker Sandboxes, billed to your Docker
            subscription (Docker Agentic Platform).
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <ToggleRow label="Enable sandboxes" hint="Adds sandbox tools for the agent. It asks before starting a sandbox unless you choose Act without asking." checked={form.sandboxEnabled} onChange={(v) => set("sandboxEnabled", v)} />
          <div className="grid grid-cols-2 gap-4">
            <Field label="Docker ID" htmlFor="dockerid">
              <Input id="dockerid" autoComplete="off" value={form.dockerId} onChange={(e) => set("dockerId", e.target.value.trim())} />
            </Field>
            <Field label="Access token" htmlFor="dockerpat">
              <Input id="dockerpat" type="password" autoComplete="off" placeholder="dckr_pat_…" value={form.dockerPat} onChange={(e) => set("dockerPat", e.target.value.trim())} />
            </Field>
          </div>
          <p className="-mt-2 text-xs text-muted-foreground">
            A Docker personal access token with <span className="font-medium text-foreground">Allow Cloud Sandboxes access</span> turned on. Stored only in this browser.
          </p>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Kit" htmlFor="sbxkit" hint="Docker sandbox kit and version, e.g. sbx/shell:3. Leave empty to use the image below.">
              <Input id="sbxkit" value={form.sandboxKit} placeholder="sbx/shell:3" onChange={(e) => set("sandboxKit", e.target.value.trim())} />
            </Field>
            <Field label="Image (when no kit)" htmlFor="sbximg" hint="Any public image, e.g. ubuntu:24.04, node:22, python:3.13.">
              <Input id="sbximg" value={form.sandboxImage} disabled={!!form.sandboxKit} onChange={(e) => set("sandboxImage", e.target.value.trim())} />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Size">
              <Select value={form.sandboxSize} onValueChange={(v) => v && set("sandboxSize", v as Settings["sandboxSize"])}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="micro">Micro (1 CPU, 2 GB)</SelectItem>
                  <SelectItem value="small">Small (2 CPUs, 4 GB)</SelectItem>
                  <SelectItem value="medium">Medium (4 CPUs, 8 GB)</SelectItem>
                  <SelectItem value="large">Large (8 CPUs, 16 GB)</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Timeout" hint="From when the sandbox starts. A timed-out sandbox restarts automatically the next time the agent needs it.">
              <Select value={String(form.sandboxTimeoutMinutes)} onValueChange={(v) => v && set("sandboxTimeoutMinutes", Number(v))}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="10">10 minutes</SelectItem>
                  <SelectItem value="30">30 minutes</SelectItem>
                  <SelectItem value="60">1 hour</SelectItem>
                  <SelectItem value="120">2 hours</SelectItem>
                  <SelectItem value="360">6 hours (Docker's default)</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field label="When it times out">
              <Select value={form.sandboxOnTimeout} onValueChange={(v) => v && set("sandboxOnTimeout", v as Settings["sandboxOnTimeout"])}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="stop">Stop it (files kept, restarts on next use)</SelectItem>
                  <SelectItem value="delete">Delete it</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>
          <ToggleRow
            label="Extend while in use"
            hint="Reset the timeout each time the agent uses the sandbox, so it only times out after that long unused. Off: it times out on schedule, even mid-task."
            checked={form.sandboxExtendWhileInUse}
            onChange={(v) => set("sandboxExtendWhileInUse", v)}
          />
          <Field label="Sandbox per">
            <Select value={form.sandboxScope} onValueChange={(v) => v && set("sandboxScope", v as Settings["sandboxScope"])}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="chat">Each chat gets its own sandbox</SelectItem>
                <SelectItem value="shared">One shared sandbox for all chats</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {form.sandboxScope === "chat" ? (
            <ToggleRow
              label="Delete after each task"
              hint="Otherwise a chat's sandbox is kept (files and installed tools persist) until you delete the chat."
              checked={form.sandboxDeleteAfterTask}
              onChange={(v) => set("sandboxDeleteAfterTask", v)}
            />
          ) : (
            <div className="flex items-center justify-between gap-4 rounded-lg border px-3 py-2 text-sm">
              <span className="min-w-0 truncate text-muted-foreground">
                {sharedName ? <>Shared sandbox: <code>{sharedName}</code></> : "No shared sandbox yet; it's created the first time the agent needs one."}
              </span>
              {sharedName && (
                <Button size="sm" variant="outline" onClick={deleteShared} disabled={dockerBusy}>
                  <Trash2Icon /> Delete
                </Button>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" onClick={testDocker} disabled={dockerBusy}>
              {dockerBusy ? <Loader2Icon className="animate-spin" /> : <PlugZapIcon />} Test access
            </Button>
            {dockerStatus && <span className="text-sm text-muted-foreground">{dockerStatus}</span>}
          </div>
          <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
              <ChevronRightIcon className={`size-3.5 transition-transform ${advancedOpen ? "rotate-90" : ""}`} /> Advanced
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="mt-3 grid gap-4">
                <Field label="Sandboxes API base" htmlFor="sbxbase" hint="Blank: https://connect.docker.com/sandboxes">
                  <Input id="sbxbase" value={form.sandboxApiBase} onChange={(e) => set("sandboxApiBase", e.target.value.trim())} />
                </Field>
                <Field label="Docker token URL" htmlFor="sbxtok" hint="Blank: Docker Hub's token exchange">
                  <Input id="sbxtok" value={form.dockerTokenUrl} onChange={(e) => set("dockerTokenUrl", e.target.value.trim())} />
                </Field>
              </div>
            </CollapsibleContent>
          </Collapsible>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Behavior</CardTitle>
          <CardDescription>What the agent may do without asking, and extra instructions.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <Field label="Default permission mode">
            <Select value={form.permissionMode} onValueChange={(v) => v && set("permissionMode", v as Settings["permissionMode"])}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ask">Ask before acting on each site</SelectItem>
                <SelectItem value="auto">Act without asking</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Separator />
          <ToggleRow
            label="Explicit-permissions prompt"
            hint="Adds the chrome_ext_explicit_permissions_prompt section from your prompts file."
            checked={form.includeExplicitPermissionsPrompt}
            onChange={(v) => set("includeExplicitPermissionsPrompt", v)}
          />
          <ToggleRow
            label="Tool-usage prompt"
            hint="Adds chrome_ext_tool_usage_prompt (always keep a TodoWrite list). It also mentions WebSearch/WebFetch, which Waypoint doesn't provide."
            checked={form.includeToolUsagePrompt}
            onChange={(v) => set("includeToolUsagePrompt", v)}
          />
          <Separator />
          <Field label="Custom instructions" htmlFor="ci" hint="Appended to the system prompt.">
            <Textarea id="ci" rows={4} value={form.customInstructions} onChange={(e) => set("customInstructions", e.target.value)} />
          </Field>
        </CardContent>
      </Card>

      <div className="flex justify-end">
        <Button onClick={save}>
          <SaveIcon /> Save
        </Button>
      </div>
    </div>
  );
}
