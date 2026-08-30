/**
 * The application shell: a fixed nav rail beside the routed content.
 *
 * The rail carries the product mark, the environment switcher, the
 * destinations, the palette trigger, and a footer of keyboard hints, so the
 * chrome answers "where am I, which environment, and what can I press" without
 * opening anything.
 */
import { Command, Moon, Sun } from "lucide-react";
import { useQueryState } from "nuqs";
import { useState } from "react";
import { Link, NavLink, Outlet } from "react-router-dom";
import { KeyGate } from "@/components/key-gate";
import { CommandPalette } from "@/components/layout/command-palette";
import { DESTINATIONS } from "@/components/layout/destinations";
import { Kbd, KeyHint } from "@/components/shared/kbd";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useEnvironments } from "@/lib/environments";
import { isDark, toggleTheme } from "@/lib/theme";
import { useKeyboardShortcut } from "@/lib/use-keyboard-shortcut";
import { envParser } from "@/lib/url-state";
import { cn } from "@/lib/utils";

/** Apple keyboards label the modifier differently from everyone else. */
const MOD_LABEL = /mac|iphone|ipad/i.test(
  typeof navigator === "undefined" ? "" : navigator.userAgent
)
  ? "cmd k"
  : "ctrl k";

/** Hints for shortcuts the shell itself binds. Screens add their own. */
const KEY_HINTS = [
  { keys: MOD_LABEL, label: "command palette" },
  { keys: "esc", label: "dismiss" },
];

export function Shell() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [dark, setDark] = useState(isDark);
  const { current, environments } = useEnvironments();
  const [env, setEnv] = useQueryState("env", envParser);

  // The palette toggles from anywhere, including from inside itself.
  useKeyboardShortcut(
    "mod+k",
    (e) => {
      e.preventDefault();
      setPaletteOpen((open) => !open);
    },
    { whileOverlayOpen: true, whileTyping: true }
  );

  // A pinned `?env=` only wins while it names an environment this mount knows.
  const selected =
    env !== null && environments.some((e) => e.name === env) ? env : current?.name;

  return (
    <TooltipProvider delayDuration={0}>
      <div className="flex h-full bg-background text-foreground">
        <aside className="flex w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar">
          <Link
            to="/"
            className="flex h-12 items-center gap-2 border-b border-sidebar-border px-3 hover:bg-accent"
          >
            <span className="h-4 w-4 bg-foreground" />
            <span className="text-sm font-semibold">Runmill</span>
          </Link>

          <div className="border-b border-sidebar-border p-2">
            <div className="mb-1 flex items-center gap-1.5 px-1 text-[10px] uppercase tracking-wider text-muted-foreground">
              Environment
              {current?.isProduction === true && (
                <span
                  className="border border-status-warning/40 px-1 text-status-warning"
                  title="This deployment serves the production environment."
                >
                  prod
                </span>
              )}
            </div>
            {selected === undefined ? (
              <div className="flex h-8 items-center border border-input px-3 text-xs text-muted-foreground">
                resolving
              </div>
            ) : (
              <Select value={selected} onValueChange={(value) => void setEnv(value)}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {environments.map((e) => (
                    <SelectItem key={e.name} value={e.name} className="text-xs">
                      {e.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          <nav className="flex-1 space-y-0.5 overflow-auto p-2">
            {DESTINATIONS.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  cn(
                    "flex h-8 w-full items-center gap-2 px-2 text-sm",
                    isActive
                      ? "bg-secondary font-medium text-secondary-foreground"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground"
                  )
                }
              >
                <item.icon className="h-4 w-4" />
                {item.label}
              </NavLink>
            ))}
          </nav>

          <div className="flex border-t border-sidebar-border">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="flex h-9 flex-1 items-center gap-2 px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Command className="h-4 w-4" />
              Search
              <Kbd className="ml-auto">{MOD_LABEL}</Kbd>
            </button>
            <button
              type="button"
              title={dark ? "Light mode" : "Dark mode"}
              onClick={() => setDark(toggleTheme())}
              className="flex h-9 w-9 items-center justify-center border-l border-sidebar-border text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-x-2 gap-y-1 border-t border-sidebar-border px-3 py-2">
            {KEY_HINTS.map((hint) => (
              <KeyHint key={hint.keys} keys={hint.keys} label={hint.label} />
            ))}
          </div>
        </aside>

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <Outlet />
        </main>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
      <KeyGate />
    </TooltipProvider>
  );
}

/** Shared header and content containers used by dashboard pages. */
export function PageHeader({ children }: { children: React.ReactNode }) {
  return (
    <header className="h-14 border-b border-border flex items-center px-6 gap-4 shrink-0">
      {children}
    </header>
  );
}

export function PageMain({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return <div className={cn("flex-1 overflow-auto p-6", className)}>{children}</div>;
}

export function PageTitle({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="flex items-center gap-3 flex-1 min-w-0">
      <div className="min-w-0">
        <h2 className="font-semibold">{title}</h2>
        {subtitle && <p className="text-xs text-muted-foreground font-mono truncate">{subtitle}</p>}
      </div>
    </div>
  );
}
