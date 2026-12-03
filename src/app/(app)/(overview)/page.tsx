import { serverApi } from "@/lib/api-client/server";
import { monthKeyFromParam, yearMonthOf } from "@/lib/dates";
import { paidDirectViewOf } from "@/lib/preferences";
import { routes } from "@/lib/routes";
import AsyncSection from "@/components/ui/AsyncSection";
import ContextBar from "@/components/shell/ContextBar";
import { PageHeader } from "@/components/ui/DataDisplay";
import OverviewLayout from "./OverviewLayout";
import OverviewMonthProvider from "./OverviewMonthProvider";
import OverviewMonthSection from "./OverviewMonthSection";
import OverviewMonthSwitcher from "./OverviewMonthSwitcher";
import { OVERVIEW_SKELETONS as SKELETON } from "./overviewSkeletons";
import AttentionSection from "./sections/AttentionSection";
import DefaultersSection from "./sections/DefaultersSection";
import MonthStats from "./sections/MonthStats";
import PaidDirectOption from "@/components/domain/PaidDirectOption";
import { BILLING_TREND_TITLE } from "@/components/domain/billingTrendTitle";
import PortfolioSection from "./sections/PortfolioSection";
import SitesSection from "./sections/SitesSection";
import TenantTypesSection from "./sections/TenantTypesSection";
import TrendSection from "./sections/TrendSection";
import VacantStat from "./sections/VacantStat";

// Each section loads on its own and streams in when ready (A12). Every call
// starts here, together, before anything awaits; a section's boundary is keyed
// by the params its data depends on, so switching the paid-direct view
// reloads only those cards. ‹ month › doesn't come back here at all: the
// provider fetches the new month as JSON and only the month cards wait (A31).
export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string; paidDirect?: string }>;
}) {
  const { month, paidDirect: paidDirectParam } = await searchParams;
  const paidDirect = paidDirectViewOf(paidDirectParam);
  const monthKey = monthKeyFromParam(month);

  const monthData = serverApi.dashboard.overview.month(yearMonthOf(monthKey), { paidDirect });
  const trend = serverApi.dashboard.overview.trend({ paidDirect });
  const houses = serverApi.dashboard.overview.houses();
  const attention = serverApi.dashboard.overview.attention();
  const portfolio = serverApi.dashboard.overview.portfolio({ paidDirect });
  const defaulters = serverApi.dashboard.defaulters();
  const paidDirectState = serverApi.dashboard.paidDirect({ paidDirect });

  return (
    <OverviewMonthProvider initial={monthData} monthKey={monthKey} paidDirect={paidDirect}>
      <OverviewLayout
        header={
          <>
            <PageHeader title="Overview" subtitle="How rent is tracking across every property." />
            <ContextBar
              period={<OverviewMonthSwitcher paidDirect={paidDirect} />}
              options={
                <PaidDirectOption view={paidDirect} state={paidDirectState} />
              }
              activeCount={paidDirect === "show" ? 1 : 0}
              resetHref={routes.dashboard()}
            />
          </>
        }
        stats={
          <OverviewMonthSection key={paidDirect} title="This month" fallback={SKELETON.stats} wide>
            <MonthStats trend={trend} paidDirect={paidDirect} />
          </OverviewMonthSection>
        }
        vacant={
          <AsyncSection title="Vacant houses" fallback={SKELETON.vacant}>
            <VacantStat houses={houses} />
          </AsyncSection>
        }
        trend={
          <AsyncSection key={paidDirect} title={BILLING_TREND_TITLE} fallback={SKELETON.trend}>
            <TrendSection trend={trend} paidDirect={paidDirect} />
          </AsyncSection>
        }
        attention={
          <AsyncSection title="Needs attention" fallback={SKELETON.attention}>
            <AttentionSection attention={attention} />
          </AsyncSection>
        }
        defaulters={
          <AsyncSection title="Top defaulters" fallback={SKELETON.defaulters}>
            <DefaultersSection defaulters={defaulters} />
          </AsyncSection>
        }
        sites={
          <OverviewMonthSection key={paidDirect} title="Collection by site" fallback={SKELETON.sites}>
            <SitesSection />
          </OverviewMonthSection>
        }
        tenantTypes={
          <OverviewMonthSection key={paidDirect} title="Tenant types" fallback={SKELETON.tenantTypes}>
            <TenantTypesSection />
          </OverviewMonthSection>
        }
        portfolio={
          <AsyncSection key={paidDirect} title="Portfolio" fallback={SKELETON.portfolio}>
            <PortfolioSection portfolio={portfolio} houses={houses} />
          </AsyncSection>
        }
      />
    </OverviewMonthProvider>
  );
}
