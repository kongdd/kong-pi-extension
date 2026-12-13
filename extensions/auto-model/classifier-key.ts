import { CredentialSynchronizationError, ModelRuntime, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, truncateToWidth } from "@earendil-works/pi-tui";

function readKey(ctx: ExtensionContext, provider: string) {
  const title = `Classifier API key · ${provider} · Global`;
  return ctx.ui.custom<string | undefined>((_tui, theme, _keys, done) => {
    const input = new Input();
    input.onSubmit = (value) => done(value.trim());
    input.onEscape = () => done(undefined);
    // Use Pi's paste and editing logic, but never render the original input.
    return {
      render: (width) => [
        theme.fg("accent", truncateToWidth(title, width)),
        truncateToWidth(`> ${"•".repeat(input.getValue().length)}`, width),
        theme.fg("dim", truncateToWidth("Enter: Save for all models on this provider · Esc: Cancel", width)),
      ],
      invalidate: () => input.invalidate(),
      handleInput: (data) => input.handleInput(data),
    };
  }, { blocked: { kind: "auth", message: title } });
}

export async function setClassifierKey(ctx: ExtensionContext, provider: string) {
  const registry = ctx.modelRegistry;
  const status = registry.getProviderAuthStatus(provider);
  if (!registry.getProvider(provider)?.auth.apiKey?.login || status.source === "runtime") {
    ctx.ui.notify(`Use /login ${provider} or check the runtime credential override.`, "warning");
    return;
  }
  const key = await readKey(ctx, provider);
  if (!key) return;
  // Pi interprets !commands and $variables in stored credentials.
  if (key.startsWith("!") || /[\s$]/.test(key)) {
    ctx.ui.notify("Enter a literal API key, not a command or environment variable.", "error");
    return;
  }
  if (status.source === "stored") {
    const replace = await ctx.ui.confirm(
      `Replace the saved ${provider} login?`, "This changes the credential for all models on this provider.",
    );
    if (!replace) return;
  }

  let saved = false;
  try {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    await runtime.login(provider, "api_key", {
      async prompt(request) {
        if (request.type !== "secret") throw new Error("Interactive login required");
        return key;
      },
      notify() {},
    });
    saved = true;
    await registry.refresh({ allowNetwork: false });
    ctx.ui.notify(`Saved ${provider} API key`, "info");
  } catch (error) {
    // Authentication errors can contain the credential itself.
    if (saved || error instanceof CredentialSynchronizationError) {
      ctx.ui.notify("API key saved. Run /reload to refresh credentials.", "warning");
    } else {
      ctx.ui.notify(`Could not configure ${provider}. Try /login ${provider}.`, "error");
    }
  }
}
