"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Button, buttonVariants } from "@repo/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@repo/ui/components/dialog";
import { Switch } from "@repo/ui/components/switch";

import { CopySecretField } from "@/components/domains/copy-secret-field";
import { APP_ROUTES } from "@/constants/routes";
import {
  rotateIdentityKeyAction,
  setIdentifiedChatEnabledAction,
} from "@/lib/actions/domain-identity";

type IdentitySettings = {
  enabled: boolean;
  effectiveEnabled: boolean;
  planAllows: boolean;
  hasKey: boolean;
  keyPrefix: string | null;
  keyCreatedAt: string | null;
  canManage: boolean;
};

export function IdentifiedChatSettings({
  domainId,
  settings,
}: {
  domainId: string;
  settings: IdentitySettings;
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(settings.enabled);
  const [keyPrefix, setKeyPrefix] = useState(settings.keyPrefix);
  const [keyCreatedAt, setKeyCreatedAt] = useState(settings.keyCreatedAt);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [keyDialogOpen, setKeyDialogOpen] = useState(false);
  const [rotateOpen, setRotateOpen] = useState(false);

  const canToggle = settings.canManage && settings.planAllows;

  const applyResult = (result: {
    enabled?: boolean;
    key?: string;
    keyPrefix?: string | null;
    keyCreatedAt?: string | null;
  }) => {
    if (result.enabled !== undefined) setEnabled(result.enabled);
    if (result.keyPrefix !== undefined) setKeyPrefix(result.keyPrefix);
    if (result.keyCreatedAt !== undefined) setKeyCreatedAt(result.keyCreatedAt);
    if (result.key) {
      setRevealedKey(result.key);
      setKeyDialogOpen(true);
    }
  };

  const toggle = async (nextEnabled: boolean) => {
    if (!canToggle || pending) return;
    setPending(true);
    setError(null);
    const result = await setIdentifiedChatEnabledAction(domainId, nextEnabled);
    setPending(false);
    if (!result.ok) {
      setError(result.error);
      toast.error(result.error);
      return;
    }
    applyResult(result);
    toast.success(
      nextEnabled
        ? "Signed-in customer chat is on"
        : "Signed-in customer chat is off",
    );
    router.refresh();
  };

  const rotate = async () => {
    setPending(true);
    setError(null);
    const result = await rotateIdentityKeyAction(domainId);
    setPending(false);
    if (!result.ok) {
      setError(result.error);
      toast.error(result.error);
      return;
    }
    setRotateOpen(false);
    applyResult(result);
    toast.success("Identity key rotated");
    router.refresh();
  };

  const closeKeyDialog = (open: boolean) => {
    setKeyDialogOpen(open);
    if (!open) setRevealedKey(null);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-sm font-medium">Signed-in customer chat</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Customers signed in on your site keep one private chat across
            devices. Ziyarn never sees their password.
          </p>
        </div>
        <Switch
          checked={settings.planAllows ? enabled : false}
          onCheckedChange={(next) => void toggle(next)}
          disabled={!canToggle || pending}
          aria-label="Enable signed-in customer chat"
        />
      </div>

      {!settings.planAllows ? (
        <p className="text-xs text-muted-foreground">
          Available on Business and above.{" "}
          <Link
            href={APP_ROUTES.DASHBOARD_BILLING}
            className="font-medium text-foreground underline underline-offset-4"
          >
            Upgrade your plan
          </Link>
          .
        </p>
      ) : settings.enabled ? (
        <p className="text-xs text-muted-foreground">
          On — customers keep their chat across devices.
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          Off — visitors chat anonymously.
        </p>
      )}

      {settings.enabled && !settings.planAllows ? (
        <p className="text-xs text-muted-foreground">
          Paused — your plan no longer includes signed-in customer chat. Existing
          conversations are kept.
        </p>
      ) : null}

      {!settings.canManage ? (
        <p className="text-xs text-muted-foreground">
          Only owners and admins can change this.
        </p>
      ) : null}

      <div className="rounded-md border bg-muted/30 p-3">
        {keyPrefix ? (
          <div className="space-y-1">
            <p className="text-xs font-medium">Identity key</p>
            <p className="font-mono text-xs">{keyPrefix}…</p>
            {keyCreatedAt ? (
              <p className="text-xs text-muted-foreground">
                Created {new Date(keyCreatedAt).toLocaleDateString()}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              The full key was shown once. Rotate it if it was lost or exposed.
            </p>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {settings.planAllows
              ? "Turn on to generate an identity key."
              : "An identity key is created when the feature is available and enabled."}
          </p>
        )}

        <div className="mt-3 flex flex-wrap gap-2">
          {keyPrefix ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setRotateOpen(true)}
              disabled={!settings.canManage || !settings.planAllows || pending}
            >
              Rotate key
            </Button>
          ) : null}
          <Link
            href={`${APP_ROUTES.DOCS}/identified-customer-chat`}
            className={buttonVariants({ variant: "ghost", size: "sm" })}
          >
            How to connect
          </Link>
        </div>
      </div>

      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      <Dialog open={keyDialogOpen} onOpenChange={closeKeyDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Copy this identity key now</DialogTitle>
            <DialogDescription>
              It will not be shown again. Store it in your server&apos;s secret
              manager — never in client code.
            </DialogDescription>
          </DialogHeader>
          {revealedKey ? (
            <CopySecretField value={revealedKey} label="Identity key" />
          ) : null}
          <DialogFooter>
            <Button onClick={() => closeKeyDialog(false)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={rotateOpen} onOpenChange={setRotateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rotate the identity key?</DialogTitle>
            <DialogDescription>
              Existing sites using the old key will stop issuing passes
              immediately. Passes already issued keep working until they expire.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRotateOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => void rotate()} disabled={pending}>
              {pending ? "Rotating…" : "Rotate key"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
