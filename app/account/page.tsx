import { createClient } from "@/lib/supabase/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { UpcomingReservationsList } from "@/components/upcoming-reservations-list";
import { PastReservationsList } from "@/components/past-reservations-list";
import { CancelledReservationsList } from "@/components/cancelled-reservations-list";
import { CreditHistoryList } from "@/components/credit-history-list";
import { CreditPackPurchaseCard } from "@/components/credit-pack-purchase-card";
import { SquareCheckoutButton } from "@/components/square-checkout-button";
import { loadSquareProducts } from "@/lib/square/load-products";
import { isPurchaseCreditPack } from "@/lib/square/products";
import { CancelSubscriptionButton } from "@/components/cancel-subscription-button";
import { CourseCalendarPanel } from "@/components/course-calendar-panel";
import { CoursePageTabs } from "@/components/course-page-tabs";
import { AccountMainTabs } from "@/components/account-main-tabs";
import {
  AccountPratiquePanel,
  dedupePracticeActivities,
} from "@/components/account-pratique-panel";
import { AccountPersonalInfo } from "@/components/account-personal-info";
import { HouseholdMembersEditor } from "@/components/household-members-editor";
import { loadAccountShare } from "@/lib/account-share";
import { fetchCoursesForListing } from "@/lib/fetch-courses-listing";
import { AccountPwaHint } from "@/components/account-pwa-hint";
import { AccountSubscriptionSummary } from "@/components/account-subscription-summary";
import { ExpiredCreditsPotPreference } from "@/components/expired-credits-pot-preference";
import { getAdminClient } from "@/lib/square/server";
import { loadExpiredCreditsPotPreference } from "@/lib/credit-expiry";
import {
  loadUserSubscription,
  syncUserSubscriptionCredits,
} from "@/lib/user-subscription";
import { formatCreditRate } from "@/lib/credit-rates";
import { unstable_noStore } from "next/cache";
import { Suspense } from "react";

const panelClassName =
  "rounded-[19px] border border-black/10 bg-white shadow-sm ring-1 ring-black/5";
const PARIS_TIMEZONE = "Europe/Paris";

const dateFormatter = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: PARIS_TIMEZONE,
});

const subscriptionPlans = [
  {
    id: "formule-01",
    label: "Abonnement 01",
    price: "90€",
    credits: "20 crédits / mois",
    amountCents: 9000,
    creditCount: 20,
  },
  {
    id: "formule-02",
    label: "Abonnement 02",
    price: "170€",
    credits: "40 crédits / mois",
    amountCents: 17000,
    creditCount: 40,
  },
  {
    id: "formule-03",
    label: "Abonnement 03",
    price: "240€",
    credits: "60 crédits / mois",
    amountCents: 24000,
    creditCount: 60,
  },
] as const;

const PRACTICE_ACTIVITY_TYPES = new Set([
  "autonomie",
  "autonomie_encadree",
  "accompagnement",
  "cuisson",
]);

function subscriptionStatusLabel(status: string) {
  switch (status) {
    case "completed":
      return {
        label: "Confirmé",
        className: "bg-emerald-100 text-emerald-900",
      };
    case "processing":
      return { label: "Traitement", className: "bg-amber-100 text-amber-900" };
    case "pending":
      return { label: "En attente", className: "bg-zinc-200 text-zinc-800" };
    case "failed":
      return { label: "Échoué", className: "bg-red-100 text-red-800" };
    case "cancelled":
      return { label: "Résilié", className: "bg-zinc-200 text-zinc-800" };
    default:
      return { label: status, className: "bg-zinc-200 text-zinc-800" };
  }
}

type Activity = {
  id: string;
  name: string;
};

type QuickReservationActivity = {
  id: string;
  name: string;
  type: string | null;
  nb_credits: number | null;
};

type Session = {
  id: string;
  start_ts: string;
  end_ts: string;
  activity_id: string;
  activity?: Activity | Activity[] | null;
};

type RegistrationStatus = {
  status: string;
  created_at: string;
};

type RegistrationStatusRow = RegistrationStatus & {
  id?: string;
  credit_id?: string | null;
  registration_id?: string | null;
  registration?: CreditSessionRegistration | CreditSessionRegistration[] | null;
};

type CreditSessionRegistration = {
  id: string;
  credit_id: string;
  session_id: string | null;
  payment_type: string | null;
  reserved_start_ts?: string | null;
  reserved_end_ts?: string | null;
  status?: RegistrationStatus | null;
  session?: Session | Session[] | null;
};

function getSession(
  session: Session | Session[] | null | undefined,
): Session | null {
  if (Array.isArray(session)) {
    return session[0] ?? null;
  }

  return session ?? null;
}

async function AccountContent() {
  unstable_noStore();
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    redirect("/auth/login");
  }

  const share = await loadAccountShare(supabase, user.id);
  const accountUserId = share.accountUserId;
  let ownerEmail = user.email ?? "";
  if (!share.isOwner) {
    const { getAdminClient } = await import("@/lib/square/server");
    const { data: ownerUser } = await getAdminClient().auth.admin.getUserById(
      accountUserId,
    );
    ownerEmail = ownerUser.user?.email ?? ownerEmail;
  }

  const squareProducts = await loadSquareProducts(supabase);
  const squareProductsById = new Map(
    squareProducts.map((product) => [product.id, product]),
  );
  const creditPackProducts = squareProducts
    .filter((product) => isPurchaseCreditPack(product))
    .sort((a, b) => a.amountCents - b.amountCents);

  const courses = await fetchCoursesForListing();

  const now = new Date().toISOString();

  // Fetch registrations with session and activity details
  const { data: registrations, error: registrationsError } = await supabase
    .from("registration")
    .select(`
      id,
      payment_type,
      session_id,
      reserved_start_ts,
      reserved_end_ts,
      participant_count,
      session:session_id (
        id,
        start_ts,
        end_ts,
        activity_id,
        activity:activity_id (
          id,
          name
        )
      )
    `)
    .eq("user_id", accountUserId);

  // Fetch latest registration_status for each registration
  const registrationIds = registrations?.map((reg) => reg.id) || [];
  const registrationStatusMap: Record<string, RegistrationStatus> = {};
  
  if (registrationIds.length > 0) {
    // Get the latest status for each registration
    const { data: statuses } = await supabase
      .from("registration_status")
      .select("registration_id, status, created_at")
      .in("registration_id", registrationIds)
      .order("created_at", { ascending: false });

    if (statuses) {
      // Create an object with the latest status for each registration
      const seenRegistrations = new Set<string>();
      statuses.forEach((status) => {
        if (!seenRegistrations.has(status.registration_id)) {
          registrationStatusMap[status.registration_id] = {
            status: status.status,
            created_at: status.created_at,
          };
          seenRegistrations.add(status.registration_id);
        }
      });
    }
  }

  // Sort registrations by latest registration_status created_at (or registration id as fallback)
  const sortedRegistrations = registrations?.sort((a, b) => {
    const statusA = registrationStatusMap[a.id];
    const statusB = registrationStatusMap[b.id];
    const dateA = statusA?.created_at ? new Date(statusA.created_at).getTime() : 0;
    const dateB = statusB?.created_at ? new Date(statusB.created_at).getTime() : 0;
    // If both have no status, maintain original order (by id)
    if (dateA === 0 && dateB === 0) {
      return a.id.localeCompare(b.id);
    }
    return dateB - dateA; // Descending order (newest first)
  }) || [];

  if (registrationsError) {
    console.error("Error fetching registrations:", registrationsError);
  }

  // Separate upcoming and past registrations
  // First, let's try to fetch sessions separately if nested query fails
  const sessionsMap: Record<string, Session> = {};
  if (registrations && registrations.length > 0) {
    const sessionIds = registrations
      .map((reg) => reg.session_id)
      .filter((id): id is string => !!id);
    
    if (sessionIds.length > 0) {
      const { data: sessionsData } = await supabase
        .from("session")
        .select(`
          id,
          start_ts,
          end_ts,
          activity_id,
          activity:activity_id (
            id,
            name
          )
        `)
        .in("id", sessionIds);
      
      if (sessionsData) {
        (sessionsData as Session[]).forEach((session) => {
          sessionsMap[session.id] = session;
        });
      }
    }
  }

  const upcomingRegistrations =
    sortedRegistrations.filter((reg) => {
      // Try to get session from nested query first, then from separate query
      let session: Session | null = getSession(reg.session);
      
      // Fallback to separate query result
      if (!session && reg.session_id) {
        session = sessionsMap[reg.session_id] ?? null;
      }
      
      if (!session || !session.start_ts) {
        return false;
      }
      
      // Exclude cancelled registrations from upcoming registrations
      const latestStatus = registrationStatusMap[reg.id];
      if (latestStatus && latestStatus.status === "CANCELLED") {
        return false;
      }
      
      return (reg.reserved_end_ts ?? session.end_ts) >= now;
    }) || [];

  const pastRegistrations =
    sortedRegistrations.filter((reg) => {
      // Try to get session from nested query first, then from separate query
      let session: Session | null = getSession(reg.session);
      
      // Fallback to separate query result
      if (!session && reg.session_id) {
        session = sessionsMap[reg.session_id] ?? null;
      }
      
      if (!session || !session.start_ts) {
        return false;
      }
      
      // Exclude cancelled registrations from past registrations
      const latestStatus = registrationStatusMap[reg.id];
      if (latestStatus && latestStatus.status === "CANCELLED") {
        return false;
      }
      
      return (reg.reserved_end_ts ?? session.end_ts) < now;
    }) || [];

  const cancelledRegistrations =
    sortedRegistrations.filter((reg) => {
      const latestStatus = registrationStatusMap[reg.id];
      return latestStatus && latestStatus.status === "CANCELLED";
    }) || [];

  await syncUserSubscriptionCredits(getAdminClient(), accountUserId);
  const subscription = await loadUserSubscription(supabase, accountUserId);

  // Fetch credit history
  const { data: creditHistory, error: creditError } = await supabase
    .from("credit")
    .select("id, amount, payment_type, created_at")
    .eq("user_id", accountUserId)
    .order("created_at", { ascending: false });

  // Fetch registration_status linked to these credits
  const creditIds = creditHistory?.map((c) => c.id) || [];
  const { data: registrationStatusesWithCredits } = creditIds.length > 0
    ? await supabase
        .from("registration_status")
        .select(`
          id,
          credit_id,
          registration_id,
          status,
          created_at,
          registration:registration_id (
            id,
            session_id,
            payment_type,
            reserved_start_ts,
            reserved_end_ts,
            session:session_id (
              id,
              start_ts,
              end_ts,
              activity_id,
              activity:activity_id (
                id,
                name
              )
            )
          )
        `)
        .in("credit_id", creditIds)
        .order("created_at", { ascending: false })
    : { data: null };

  // Create an object of credit_id to registration/session info with status
  // Only use the latest registration_status for each credit (already ordered by created_at desc)
  const creditSessionMap: Record<string, CreditSessionRegistration> = {};
  if (registrationStatusesWithCredits) {
    const seenCredits = new Set<string>();
    (registrationStatusesWithCredits as RegistrationStatusRow[]).forEach((regStatus) => {
      if (regStatus.credit_id && regStatus.registration && !seenCredits.has(regStatus.credit_id)) {
        // Handle nested registration data (could be array or object)
        const registration = Array.isArray(regStatus.registration)
          ? regStatus.registration[0]
          : regStatus.registration;

        if (registration) {
          // Handle nested session data
          let session = null;
          if (registration.session) {
            if (Array.isArray(registration.session)) {
              session = registration.session[0] || null;
            } else if (typeof registration.session === "object") {
              session = registration.session;
            }
          }

          creditSessionMap[regStatus.credit_id] = {
            ...registration,
            credit_id: regStatus.credit_id,
            session: session,
            status: {
              status: regStatus.status,
              created_at: regStatus.created_at,
            },
          };
          seenCredits.add(regStatus.credit_id);
        }
      }
    });
  }

  if (creditError) {
    console.error("Error fetching credit history:", creditError);
  }

  const { data: subscriptionPurchases } = await supabase
    .from("square_purchase")
    .select(
      "id, product_id, status, credits, fulfilled_at, created_at, amount_cents",
    )
    .eq("user_id", accountUserId)
    .eq("product_kind", "subscription")
    .neq("status", "pending")
    .order("created_at", { ascending: false });

  const { data: practiceActivities, error: practiceActivitiesError } =
    await supabase
      .from("activity")
      .select("id, name, type, nb_credits")
      .in("type", Array.from(PRACTICE_ACTIVITY_TYPES))
      .is("deleted_at", null)
      .order("name", { ascending: true });

  if (practiceActivitiesError) {
    console.error(
      "Error fetching practice reservation activities:",
      practiceActivitiesError,
    );
  }

  const practiceItems = (practiceActivities ?? []) as QuickReservationActivity[];
  const practiceActivityIds = practiceItems.map((activity) => activity.id);
  const { data: upcomingPracticeSessions } = practiceActivityIds.length
    ? await supabase
        .from("session")
        .select("activity_id")
        .in("activity_id", practiceActivityIds)
        .gte("end_ts", new Date().toISOString())
    : { data: [] as { activity_id: string }[] };
  const bookablePracticeActivityIds = new Set(
    (upcomingPracticeSessions ?? []).map((session) => session.activity_id),
  );
  const quickPracticeItems = dedupePracticeActivities(
    practiceItems,
    bookablePracticeActivityIds,
  );

  // Calculate total credits
  const totalCredits =
    creditHistory?.reduce((sum, credit) => {
      const amount =
        typeof credit.amount === "number"
          ? credit.amount
          : parseFloat(String(credit.amount)) || 0;
      return sum + amount;
    }, 0) || 0;

  const { getUserLegalCompliance } = await import("@/lib/legal/status");
  const legalStatus = await getUserLegalCompliance(supabase, accountUserId);
  const refuseExpiredCreditsToCommonPot = await loadExpiredCreditsPotPreference(
    getAdminClient(),
    accountUserId,
  );

  return (
    <div className="w-full text-black">
      <div className="mb-8 grid gap-5 md:mb-10 md:grid-cols-[1fr_auto] md:items-end">
        <div className="max-w-[860px]">
          <h1 className="text-[28px] font-bold leading-tight tracking-[-0.02em] md:text-[36px]">
            Bonjour
          </h1>
          <p className="mt-2 text-base leading-normal text-black/65 md:text-lg">
            Réservations, crédits et historique — tout au même endroit.
          </p>
        </div>
        <div className="flex flex-col gap-3 sm:flex-row md:justify-end">
          <div className="rounded-[16px] border border-[#4a56dd]/25 bg-white px-6 py-4 shadow-sm ring-1 ring-black/5">
            <span className="block text-xs font-semibold uppercase tracking-[0.14em] text-black/50">
              Crédits
            </span>
            <span className="mt-1 block text-[34px] font-bold leading-none text-[#4a56dd]">
              {Math.round(totalCredits)}
            </span>
          </div>
        </div>
      </div>

      <AccountPwaHint />

        {!legalStatus.complete ? (
          <div className="mb-8 rounded-[16px] border border-[#f56800]/40 bg-white p-5 shadow-sm ring-1 ring-black/5">
            <p className="text-lg font-semibold text-black/80">
              Documents à signer avant votre première réservation
            </p>
            <p className="mt-2 text-sm text-black/65">
              Règlement intérieur, décharge de responsabilité et choix pour le
              droit à l’image.
            </p>
            <Link
              href="/account/documents?next=%2Faccount%3Ftab%3Dinfos"
              className="mt-4 inline-flex text-base font-semibold text-[#4a56dd] underline underline-offset-2"
            >
              Signer maintenant
            </Link>
          </div>
        ) : null}

        <AccountMainTabs
          reservations={
            <Card className={panelClassName}>
              <CardHeader className="border-b border-black/10 p-5 md:p-7">
                <CardTitle className="text-[24px] font-semibold leading-tight text-black/80 md:text-[28px]">
                  Mes réservations
                </CardTitle>
                <CardDescription className="mt-2 text-sm leading-normal text-black/65 md:text-base">
                  Gérez vos réservations à venir, passées et annulées
                </CardDescription>
              </CardHeader>
              <CardContent className="p-5 md:p-7">
                <Tabs defaultValue="upcoming" className="w-full">
                  <TabsList className="grid h-auto w-full grid-cols-3 rounded-[14px] bg-[#f2f2f2] p-1 text-black/60">
                    <TabsTrigger
                      value="upcoming"
                      className="rounded-[11px] py-2 text-sm font-semibold data-[state=active]:bg-white data-[state=active]:text-[#4a56dd] data-[state=active]:shadow-sm"
                    >
                      À venir
                    </TabsTrigger>
                    <TabsTrigger
                      value="past"
                      className="rounded-[11px] py-2 text-sm font-semibold data-[state=active]:bg-white data-[state=active]:text-[#4a56dd] data-[state=active]:shadow-sm"
                    >
                      Passées
                    </TabsTrigger>
                    <TabsTrigger
                      value="cancelled"
                      className="rounded-[11px] py-2 text-sm font-semibold data-[state=active]:bg-white data-[state=active]:text-[#4a56dd] data-[state=active]:shadow-sm"
                    >
                      Annulées
                    </TabsTrigger>
                  </TabsList>
                  <TabsContent value="upcoming" className="mt-6">
                    <UpcomingReservationsList
                      registrations={upcomingRegistrations}
                      sessionsMap={sessionsMap}
                      registrationStatusMap={registrationStatusMap}
                      error={registrationsError?.message}
                    />
                  </TabsContent>
                  <TabsContent value="past" className="mt-6">
                    <PastReservationsList
                      registrations={pastRegistrations}
                      sessionsMap={sessionsMap}
                      error={registrationsError?.message}
                    />
                  </TabsContent>
                  <TabsContent value="cancelled" className="mt-6">
                    <CancelledReservationsList
                      registrations={cancelledRegistrations}
                      sessionsMap={sessionsMap}
                      registrationStatusMap={registrationStatusMap}
                      error={registrationsError?.message}
                    />
                  </TabsContent>
                </Tabs>
              </CardContent>
            </Card>
          }
          cours={
            <Card className={panelClassName}>
              <CardHeader className="border-b border-black/10 p-5 md:p-7">
                <CardTitle className="text-[24px] font-semibold leading-tight text-black/80 md:text-[28px]">
                  Cours
                </CardTitle>
                <CardDescription className="mt-2 text-sm leading-normal text-black/65 md:text-base">
                  Calendrier et catalogue — comme sur le site
                </CardDescription>
              </CardHeader>
              <CardContent className="p-5 md:p-7">
                <CoursePageTabs
                  embedded
                  courses={courses}
                  calendarPanel={<CourseCalendarPanel />}
                />
              </CardContent>
            </Card>
          }
          pratique={
            <AccountPratiquePanel activities={quickPracticeItems} />
          }
          infos={
            <Card className={panelClassName}>
              <CardHeader className="border-b border-black/10 p-5 md:p-7">
                <CardTitle className="text-[24px] font-semibold leading-tight text-black/80 md:text-[28px]">
                  Mes infos
                </CardTitle>
                <CardDescription className="mt-2 text-sm leading-normal text-black/65 md:text-base">
                  Identité, coordonnées, foyer et documents signés
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-10 p-5 md:p-7">
                <AccountSubscriptionSummary subscription={subscription} />
                <div className="border-t border-black/10 pt-8">
                  <ExpiredCreditsPotPreference
                    userId={accountUserId}
                    refuse={refuseExpiredCreditsToCommonPot}
                  />
                </div>
                <div className="border-t border-black/10 pt-8">
                <AccountPersonalInfo
                  firstName={
                    typeof user.user_metadata?.first_name === "string"
                      ? user.user_metadata.first_name
                      : null
                  }
                  lastName={
                    typeof user.user_metadata?.last_name === "string"
                      ? user.user_metadata.last_name
                      : null
                  }
                  email={share.isOwner ? user.email : ownerEmail}
                  profile={legalStatus.profile}
                  signedDocuments={legalStatus.signedDocuments}
                  imageRights={legalStatus.imageRights}
                  editable
                />
                </div>
                <div className="border-t border-black/10 pt-8">
                  <HouseholdMembersEditor
                    userId={accountUserId}
                    memberNames={legalStatus.profile?.member_names}
                    childNames={legalStatus.profile?.child_names}
                    ownerEmail={ownerEmail}
                    partner={share.partner}
                    canInvite={share.isOwner}
                  />
                </div>
              </CardContent>
            </Card>
          }
          credits={
            <>
              <Card className={panelClassName}>
                <CardHeader className="border-b border-black/10 p-5 md:p-7">
                  <CardTitle className="text-[24px] font-semibold leading-tight text-black/80 md:text-[28px]">
                    Mes formules
                  </CardTitle>
                  <CardDescription className="mt-2 text-sm leading-normal text-black/65 md:text-base">
                    Souscriptions liées à votre compte
                  </CardDescription>
                </CardHeader>
                <CardContent className="p-6 md:p-8">
                  {!subscriptionPurchases?.length ? (
                    <p className="text-base leading-normal text-black/60">
                      Aucune formule Square enregistrée pour le moment. Les achats
                      réalisés depuis cette page apparaîtront ici après paiement.
                    </p>
                  ) : (
                    <div className="overflow-x-auto rounded-[14px] border border-black/10">
                      <table className="w-full min-w-[520px] text-left text-sm">
                        <thead className="border-b border-black/10 bg-[#f2f2f2] text-black/70">
                          <tr>
                            <th className="px-4 py-3 font-semibold">Formule</th>
                            <th className="px-4 py-3 font-semibold">Crédits</th>
                            <th className="px-4 py-3 font-semibold">Statut</th>
                            <th className="px-4 py-3 font-semibold">Date</th>
                            <th className="px-4 py-3 font-semibold">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-black/10 bg-white">
                          {subscriptionPurchases.map((row) => {
                            const product = squareProductsById.get(row.product_id);
                            const name =
                              product?.name ?? row.product_id ?? "Formule inconnue";
                            const status = subscriptionStatusLabel(row.status);
                            const when = row.fulfilled_at ?? row.created_at;
                            const whenDate = when ? new Date(when) : null;
                            return (
                              <tr key={row.id}>
                                <td className="px-4 py-3 font-medium text-black">
                                  {name}
                                </td>
                                <td className="px-4 py-3 text-black/80">
                                  {Number(row.credits)}
                                </td>
                                <td className="px-4 py-3">
                                  <span
                                    className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold ${status.className}`}
                                  >
                                    {status.label}
                                  </span>
                                </td>
                                <td className="px-4 py-3 text-black/70">
                                  {whenDate
                                    ? dateFormatter.format(whenDate)
                                    : "—"}
                                </td>
                                <td className="px-4 py-3">
                                  {row.status === "completed" ? (
                                    <CancelSubscriptionButton purchaseId={row.id} />
                                  ) : (
                                    <span className="text-xs text-black/45">—</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card className={panelClassName}>
                <CardHeader className="border-b border-black/10 p-6 md:p-8">
                  <CardTitle className="text-[24px] font-semibold leading-tight text-black/80 md:text-[28px]">
                    Mon abonnement
                  </CardTitle>
                  <CardDescription className="mt-3 text-base leading-normal text-black/65">
                    Retrouvez les formules mensuelles et les démarches pour gérer
                    votre abonnement
                  </CardDescription>
                </CardHeader>
                <CardContent className="p-6 md:p-8">
                  <div className="grid gap-3 md:grid-cols-3">
                    {subscriptionPlans.map((plan) => (
                      <div
                        key={plan.label}
                        className="flex h-full flex-col rounded-[14px] border border-[#f56800]/60 bg-[#fff8f0] p-5"
                      >
                        <p className="text-sm font-semibold uppercase tracking-[0.14em] text-[#c97a25]">
                          {plan.label}
                        </p>
                        <p className="mt-3 text-[34px] font-semibold leading-none text-black">
                          {plan.price}
                        </p>
                        <p className="mt-1 text-lg font-semibold leading-tight text-black/80">
                          {plan.credits}
                        </p>
                        <p className="mt-1 text-sm text-black/50">
                          {formatCreditRate(plan.amountCents, plan.creditCount)}
                        </p>
                        <SquareCheckoutButton
                          productId={plan.id}
                          className="mt-5 inline-flex w-full shrink-0 justify-center rounded-[14px] bg-[#f56800] px-4 py-3 text-sm font-semibold text-white transition hover:bg-[#d95700] disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          Souscrire
                        </SquareCheckoutButton>
                      </div>
                    ))}
                  </div>
                  <p className="mt-5 text-sm leading-normal text-black/60">
                    Les abonnements ont une durée d&apos;engagement de 3 mois, puis
                    peuvent être résiliés chaque mois. Les crédits non utilisés
                    restent disponibles et se cumulent. Les abonnements se
                    réservent uniquement sur place. Après résiliation, vous
                    disposez de 3 mois pour utiliser votre solde de crédits.
                  </p>
                </CardContent>
              </Card>

              <Card className={panelClassName}>
                <CardHeader className="border-b border-black/10 p-6 md:p-8">
                  <CardTitle className="text-[24px] font-semibold leading-tight text-black/80 md:text-[28px]">
                    Acheter des crédits
                  </CardTitle>
                  <CardDescription className="mt-3 text-base leading-normal text-black/65">
                    Rechargez votre compte pour réserver vos prochains créneaux
                  </CardDescription>
                </CardHeader>
                <CardContent className="p-6 md:p-8">
                  <p className="mb-3 text-sm font-semibold uppercase tracking-[0.14em] text-[#f56800]">
                    Packs de crédits
                  </p>
                  <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                    {creditPackProducts.map((pack) => (
                      <CreditPackPurchaseCard
                        key={pack.id}
                        productId={pack.id}
                        amountCents={pack.amountCents}
                        credits={pack.credits}
                        catalogObjectId={pack.catalogObjectId}
                        isLoggedIn
                        returnPath="/account?tab=credits"
                        className="min-h-[180px] p-4"
                        buttonClassName="mt-4 inline-flex w-full justify-center rounded-[12px] bg-[#f56800] px-3 py-2 text-xs font-semibold text-white transition hover:bg-[#d95700] disabled:cursor-not-allowed disabled:opacity-60"
                      />
                    ))}
                  </div>
                  <p className="mt-5 text-sm leading-normal text-black/60">
                    Les crédits sont valables un an à partir de leur date
                    d&apos;achat. Ils s&apos;ajoutent au solde déjà disponible sur votre
                    compte.
                  </p>
                </CardContent>
              </Card>

              <Card className={panelClassName}>
                <CardHeader className="border-b border-black/10 p-6 md:p-8">
                  <CardTitle className="text-[24px] font-semibold leading-tight text-black/80 md:text-[28px]">
                    Historique des crédits
                  </CardTitle>
                  <CardDescription className="mt-3 text-base leading-normal text-black/65">
                    Détail de vos crédits ajoutés
                  </CardDescription>
                </CardHeader>
                <CardContent className="p-6 md:p-8">
                  <CreditHistoryList
                    creditHistory={creditHistory || []}
                    creditSessionMap={creditSessionMap}
                  />
                </CardContent>
              </Card>
            </>
          }
        />
    </div>
  );
}

export default function AccountPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-[40vh] w-full items-center justify-center text-base text-black/60">
          Chargement…
        </div>
      }
    >
      <AccountContent />
    </Suspense>
  );
}

