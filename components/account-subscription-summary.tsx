import type { UserSubscription } from "@/lib/user-subscription";

const dateFormatter = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Europe/Paris",
});

function formatDate(value: string | null) {
  if (!value) return "—";
  return dateFormatter.format(new Date(`${value}T12:00:00`));
}

export function AccountSubscriptionSummary({
  subscription,
}: {
  subscription: UserSubscription | null;
}) {
  const isActive = Boolean(subscription?.is_active);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-black/85">Abonnement</h2>
        <p className="mt-1 text-sm text-black/60">
          Ces informations sont gérées par l&apos;atelier. Vous pouvez les
          consulter, sans les modifier.
        </p>
      </div>

      <dl className="grid gap-4 sm:grid-cols-3">
        <div>
          <dt className="text-xs font-semibold uppercase tracking-[0.12em] text-black/45">
            Abonné.e
          </dt>
          <dd className="mt-1 text-base font-medium text-black">
            {isActive ? "Oui" : "Non"}
          </dd>
        </div>
        <div>
          <dt className="text-xs font-semibold uppercase tracking-[0.12em] text-black/45">
            Début
          </dt>
          <dd className="mt-1 text-base font-medium text-black">
            {formatDate(subscription?.start_date ?? null)}
          </dd>
        </div>
        <div>
          <dt className="text-xs font-semibold uppercase tracking-[0.12em] text-black/45">
            Crédits mensuels
          </dt>
          <dd className="mt-1 text-base font-medium text-black">
            {subscription?.monthly_credits
              ? Math.round(subscription.monthly_credits)
              : "—"}
          </dd>
        </div>
      </dl>

      {!isActive && subscription?.credits_usable_until ? (
        <p className="text-sm text-black/65">
          Vos crédits restent utilisables jusqu&apos;au{" "}
          {formatDate(subscription.credits_usable_until)}.
        </p>
      ) : null}
    </div>
  );
}
