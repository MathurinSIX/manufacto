"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import { saveUserSubscription } from "@/app/admin/actions";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { defaultCreditsUsableUntil } from "@/lib/user-subscription";
import type { UserSubscription } from "@/lib/user-subscription";

type AdminUserSubscriptionFormProps = {
  userId: string;
  subscription: UserSubscription | null;
};

export function AdminUserSubscriptionForm({
  userId,
  subscription,
}: AdminUserSubscriptionFormProps) {
  const router = useRouter();
  const [isActive, setIsActive] = useState(Boolean(subscription?.is_active));
  const [startDate, setStartDate] = useState(subscription?.start_date ?? "");
  const [monthlyCredits, setMonthlyCredits] = useState(
    subscription?.monthly_credits ? String(subscription.monthly_credits) : "",
  );
  const [creditsUsableUntil, setCreditsUsableUntil] = useState(
    subscription?.credits_usable_until ?? defaultCreditsUsableUntil(),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const showDeactivationFields =
    !isActive && Boolean(subscription?.is_active);

  const helper = useMemo(() => {
    if (isActive) {
      return "Les crédits mensuels sont ajoutés chaque mois à la date anniversaire du début d'abonnement.";
    }
    if (subscription?.is_active) {
      return "En désactivant l'abonnement, les crédits restent utilisables jusqu'à la date indiquée.";
    }
    return "Aucun abonnement actif.";
  }, [isActive, subscription?.is_active]);

  const handleActiveChange = (checked: boolean) => {
    setIsActive(checked);
    setSuccess(null);
    setError(null);
    if (!checked) {
      setCreditsUsableUntil(
        subscription?.credits_usable_until ?? defaultCreditsUsableUntil(),
      );
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSuccess(null);

    const result = await saveUserSubscription({
      userId,
      isActive,
      startDate: startDate || null,
      monthlyCredits: Number(monthlyCredits),
      creditsUsableUntil: isActive ? null : creditsUsableUntil,
    });

    setSaving(false);

    if (result.error) {
      setError(result.error);
      return;
    }

    setSuccess("Abonnement enregistré.");
    router.refresh();
  };

  return (
    <div className="space-y-4">
      <label className="flex items-center gap-2 text-sm font-medium">
        <Checkbox
          checked={isActive}
          onCheckedChange={(value) => handleActiveChange(value === true)}
        />
        Abonné.e
      </label>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="subscription-start">Date de début</Label>
          <Input
            id="subscription-start"
            type="date"
            value={startDate}
            onChange={(event) => setStartDate(event.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="subscription-credits">Crédits mensuels</Label>
          <Input
            id="subscription-credits"
            type="number"
            min="1"
            step="1"
            value={monthlyCredits}
            onChange={(event) => setMonthlyCredits(event.target.value)}
          />
        </div>
      </div>

      {showDeactivationFields ? (
        <div className="space-y-2">
          <Label htmlFor="subscription-usable-until">
            Fin d&apos;utilisation des crédits
          </Label>
          <Input
            id="subscription-usable-until"
            type="date"
            value={creditsUsableUntil}
            onChange={(event) => setCreditsUsableUntil(event.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            Par défaut, un mois après la désactivation.
          </p>
        </div>
      ) : null}

      {!isActive && !subscription?.is_active && subscription?.credits_usable_until ? (
        <p className="text-sm text-muted-foreground">
          Crédits utilisables jusqu&apos;au{" "}
          {new Intl.DateTimeFormat("fr-FR", {
            day: "numeric",
            month: "long",
            year: "numeric",
            timeZone: "Europe/Paris",
          }).format(new Date(`${subscription.credits_usable_until}T12:00:00`))}
          .
        </p>
      ) : null}

      <p className="text-sm text-muted-foreground">{helper}</p>

      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      {success ? <p className="text-sm text-green-700">{success}</p> : null}

      <Button type="button" onClick={() => void handleSave()} disabled={saving}>
        {saving ? "Enregistrement…" : "Enregistrer l'abonnement"}
      </Button>
    </div>
  );
}
