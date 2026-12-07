/** Steps checklist and artifact chips rendered inside the Job Inspector drawer. */
import { T, useGT } from "gt-react";
import {
  CheckCircle2Icon,
  CircleIcon,
  ExternalLinkIcon,
  Loader2Icon,
  XCircleIcon,
} from "lucide-react";

import { Badge } from "../../components/ui/badge";
import { sanitizeJobHref, type JobArtifact, type JobStep } from "./jobTypes";

export function JobStepsSection({ steps }: { readonly steps: ReadonlyArray<JobStep> }) {
  const gt = useGT();
  if (steps.length === 0) return null;
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
      <div className="border-b border-border/75 px-3 py-1.5 text-3xs font-semibold tracking-wider text-muted-foreground uppercase">
        <T>Steps</T>
      </div>
      <div className="divide-y divide-border/75">
        {steps.map((step) => {
          const safeHref = sanitizeJobHref(step.href);
          return (
            <div
              key={step.id}
              className={
                step.state === "active"
                  ? "flex items-center justify-between gap-2 bg-info/6 px-3 py-1.5 text-xs"
                  : "flex items-center justify-between gap-2 px-3 py-1.5 text-xs"
              }
            >
              <div className="flex min-w-0 items-center gap-2">
                {step.state === "done" ? (
                  <CheckCircle2Icon className="size-3.5 shrink-0 text-success-foreground" />
                ) : step.state === "failed" ? (
                  <XCircleIcon className="size-3.5 shrink-0 text-destructive-foreground" />
                ) : step.state === "active" ? (
                  <Loader2Icon className="size-3.5 shrink-0 animate-spin text-info-foreground" />
                ) : (
                  <CircleIcon className="size-3.5 shrink-0 text-muted-foreground/60" />
                )}
                <span className="truncate font-medium">{step.label}</span>
                {step.detail ? (
                  <span className="truncate text-2xs text-muted-foreground">{step.detail}</span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {step.badge ? (
                  <Badge size="sm" variant="outline">
                    {step.badge}
                  </Badge>
                ) : null}
                {safeHref ? (
                  <a
                    href={safeHref}
                    target="_blank"
                    rel="noreferrer"
                    className="text-info-foreground hover:underline"
                    aria-label={gt("Open link for {label}", { label: step.label })}
                  >
                    <ExternalLinkIcon className="size-3" />
                  </a>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function JobArtifactsSection({
  artifacts,
}: {
  readonly artifacts: ReadonlyArray<JobArtifact>;
}) {
  if (artifacts.length === 0) return null;
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
      <div className="border-b border-border/75 px-3 py-1.5 text-3xs font-semibold tracking-wider text-muted-foreground uppercase">
        <T>Artifacts</T>
      </div>
      <div className="flex flex-wrap gap-1.5 px-3 py-2.5">
        {artifacts.map((art) => {
          const href = sanitizeJobHref(art.href);
          if (href) {
            return (
              <a
                key={`${art.label}:${href}`}
                href={href}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-full border border-info/30 bg-info/8 px-2 py-0.5 text-2xs text-info-foreground transition-colors hover:border-info/50 hover:bg-info/14"
              >
                <span>{art.label}</span>
                <ExternalLinkIcon className="size-3" />
              </a>
            );
          }
          return (
            <span
              key={`${art.label}:${art.path ?? ""}`}
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-3xs text-muted-foreground dark:bg-code"
            >
              <span className="text-foreground">{art.label}</span>
              {art.path ? <span>{art.path}</span> : null}
            </span>
          );
        })}
      </div>
    </div>
  );
}
