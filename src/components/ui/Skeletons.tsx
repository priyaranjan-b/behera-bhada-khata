// Skeleton stand-ins for route-level `loading.tsx` files: one per card, sized
// like the real component so the page doesn't jump when data arrives.
// Server-safe (no "use client").
import Box from "@mui/material/Box";
import AppCard from "@/components/ui/AppCard";
import CardContent from "@mui/material/CardContent";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { TREND_CHART_HEIGHT } from "./chartHeights";

/** Wraps a page's skeletons and announces the loading state once. */
export function PageSkeleton({ label = "Loading…", children }: { label?: string; children: React.ReactNode }) {
  return (
    <Stack role="status" aria-live="polite" aria-label={label} aria-busy spacing={2}>
      {children}
    </Stack>
  );
}

/** Matches `PageHeader`: h4 title, body2 subtitle, optional action on the right. */
export function PageHeaderSkeleton({ action = false }: { action?: boolean }) {
  return (
    <Stack
      aria-hidden
      direction={{ xs: "column", sm: "row" }}
      spacing={2}
      sx={{ alignItems: { xs: "flex-start", sm: "center" }, justifyContent: "space-between" }}
    >
      <Box sx={{ minWidth: 0, width: { xs: "100%", sm: 320 } }}>
        <Typography variant="h4">
          <Skeleton width="55%" />
        </Typography>
        <Typography variant="body2">
          <Skeleton width="90%" />
        </Typography>
      </Box>
      {action ? <Skeleton variant="rounded" width={200} height={40} /> : null}
    </Stack>
  );
}

/** Matches `ContextBar`: the full-width strip with the period switcher, and the options from `md`. */
export function ContextBarSkeleton() {
  return (
    <Stack
      aria-hidden
      direction="row"
      sx={{
        mx: { xs: -2, sm: -3 },
        px: { xs: 2, sm: 3 },
        py: 1,
        borderTop: "1px solid",
        borderBottom: "1px solid",
        borderColor: "divider",
        alignItems: "center",
        justifyContent: "space-between",
      }}
    >
      <Skeleton variant="rounded" width={216} height={44} />
      <Skeleton variant="rounded" width={240} height={40} sx={{ display: { xs: "none", md: "block" } }} />
      <Skeleton variant="circular" width={44} height={44} sx={{ display: { xs: "block", md: "none" } }} />
    </Stack>
  );
}

/** Matches `PageTabs`: the "Section" select on phones, a row of tab labels over a divider from `sm`. */
export function TabsSkeleton({ tabs = 4 }: { tabs?: number }) {
  return (
    <Box aria-hidden sx={{ mb: 2 }}>
      <Skeleton variant="rounded" height={40} sx={{ display: { xs: "block", sm: "none" } }} />
      <Stack direction="row" spacing={2} sx={{ display: { xs: "none", sm: "flex" }, borderBottom: 1, borderColor: "divider", pb: 1 }}>
        {Array.from({ length: tabs }, (_, i) => (
          <Skeleton key={i} variant="rounded" width={88} height={28} />
        ))}
      </Stack>
    </Box>
  );
}

/** Matches `StatCard`: title + icon tile, value + badge, caption, and the 50px sparkline only with `sparkline`. */
export function StatCardSkeleton({ sparkline = false }: { sparkline?: boolean }) {
  return (
    // StatCard's phone padding and spacing, so the swap doesn't jump.
    <AppCard aria-hidden sx={{ height: "100%", flexGrow: 1, p: { xs: 1.5, sm: 2 } }}>
      <CardContent sx={{ display: "flex", flexDirection: "column", gap: { xs: 0.5, sm: 1 } }}>
        <Stack direction="row" sx={{ alignItems: "flex-start", justifyContent: "space-between", gap: 1 }}>
          <Typography variant="subtitle2" sx={{ flexGrow: 1, pt: 0.5 }}>
            <Skeleton width="50%" />
          </Typography>
          <Skeleton variant="rounded" sx={{ width: { xs: 32, sm: 40 }, height: { xs: 32, sm: 40 }, borderRadius: 1.5 }} />
        </Stack>
        <Stack
          direction={{ xs: "column", sm: "row" }}
          sx={{ justifyContent: "space-between", alignItems: { xs: "flex-start", sm: "center" }, gap: { xs: 0.5, sm: 1 } }}
        >
          <Typography variant="h4" sx={{ flexGrow: 1, width: "100%", typography: { xs: "h6", sm: "h4" } }}>
            <Skeleton width="60%" />
          </Typography>
          <Skeleton variant="rounded" width={64} height={24} />
        </Stack>
        <Typography variant="caption">
          <Skeleton width="70%" />
        </Typography>
        {sparkline ? <Skeleton variant="rounded" height={50} sx={{ display: { xs: "none", sm: "block" } }} /> : null}
      </CardContent>
    </AppCard>
  );
}

/** Hidden on phones only: the body of a skeleton whose card is `SectionCard collapseOnPhone` (A26). */
const PHONE_HIDDEN = { display: { xs: "none", sm: "block" } } as const;

/**
 * The heading row's right-hand control: the card's own (a button, a badge),
 * plus on phones the 44px chevron of a collapsible card (`SectionCard
 * collapseOnPhone`), whose own control shows there only while it's open.
 */
function HeadingControlSkeleton({
  width,
  height,
  collapseOnPhone,
  startOpen,
}: {
  width: number;
  height: number;
  collapseOnPhone: boolean;
  startOpen: boolean;
}) {
  if (!collapseOnPhone) return <Skeleton variant="rounded" width={width} height={height} />;
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
      <Skeleton variant="rounded" width={width} height={height} sx={startOpen ? undefined : PHONE_HIDDEN} />
      <Skeleton variant="circular" width={44} height={44} sx={{ display: { xs: "block", sm: "none" } }} />
    </Stack>
  );
}

/**
 * Matches `BillingCollectionChart`: header row, total, caption and the chart
 * (`TREND_CHART_HEIGHT`, shorter on phones). `height` for another chart card;
 * `collapseOnPhone` for one that is just its heading on phones.
 */
export function ChartCardSkeleton({
  height = TREND_CHART_HEIGHT,
  collapseOnPhone = false,
  startOpen = false,
  subline = false,
}: {
  height?: number | { xs: number; sm: number };
  /** As `SectionCard`'s: on phones the body shows only when `startOpen`. */
  collapseOnPhone?: boolean;
  startOpen?: boolean;
  /** `BillingCollectionChart`'s extra line under the total (received in cash) and its two-line caption. */
  subline?: boolean;
}) {
  const bodyHidden = collapseOnPhone && !startOpen;
  return (
    <AppCard aria-hidden sx={{ width: "100%" }}>
      <CardContent>
        <Stack direction="row" sx={{ alignItems: "flex-start", justifyContent: "space-between", gap: 1 }}>
          <Typography variant="subtitle2" gutterBottom sx={{ width: 160 }}>
            <Skeleton />
          </Typography>
          <HeadingControlSkeleton width={96} height={30} collapseOnPhone={collapseOnPhone} startOpen={startOpen} />
        </Stack>
        <Box sx={bodyHidden ? PHONE_HIDDEN : undefined}>
          <Typography variant="h4" sx={{ width: 180 }}>
            <Skeleton />
          </Typography>
          {subline ? (
            <>
              <Typography variant="body2" sx={{ width: 160 }}>
                <Skeleton />
              </Typography>
              <Typography variant="caption" component="p" sx={{ width: "100%", maxWidth: 420 }}>
                <Skeleton />
              </Typography>
              <Typography variant="caption" component="p" sx={{ width: 200 }}>
                <Skeleton />
              </Typography>
            </>
          ) : (
            <Typography variant="caption" component="p" sx={{ width: 240 }}>
              <Skeleton />
            </Typography>
          )}
          <Skeleton variant="rounded" sx={{ mt: 2.5, height }} />
        </Box>
      </CardContent>
    </AppCard>
  );
}

/**
 * Matches a `SectionCard` of `DetailRow`s (label left, value right).
 * `collapseOnPhone` / `startOpen` as the card's: on phones its rows show only
 * when it starts open.
 */
export function DetailCardSkeleton({
  rows = 4,
  action = true,
  collapseOnPhone = false,
  startOpen = false,
}: {
  rows?: number;
  /** The card has a heading control (a badge, a link); false draws none. */
  action?: boolean;
  collapseOnPhone?: boolean;
  startOpen?: boolean;
}) {
  const rowsHidden = collapseOnPhone && !startOpen;
  return (
    <AppCard aria-hidden component="section">
      <Stack spacing={2}>
        <Stack direction="row" sx={{ alignItems: "center", justifyContent: "space-between" }}>
          <Typography variant="subtitle2" sx={{ width: 160 }}>
            <Skeleton />
          </Typography>
          {action ? (
            <HeadingControlSkeleton width={72} height={24} collapseOnPhone={collapseOnPhone} startOpen={startOpen} />
          ) : collapseOnPhone ? (
            <Skeleton variant="circular" width={44} height={44} sx={{ display: { xs: "block", sm: "none" } }} />
          ) : null}
        </Stack>
        {Array.from({ length: rows }, (_, i) => (
          <Stack
            key={i}
            direction="row"
            sx={[{ justifyContent: "space-between", gap: 2 }, rowsHidden && PHONE_HIDDEN]}
          >
            <Typography variant="body2" sx={{ width: "30%" }}>
              <Skeleton />
            </Typography>
            <Typography variant="body2" sx={{ width: "40%" }}>
              <Skeleton />
            </Typography>
          </Stack>
        ))}
      </Stack>
    </AppCard>
  );
}

/** Matches a section heading over a group of cards: h6 title, body2 caption (a site on Properties). */
export function SectionHeadingSkeleton() {
  return (
    <Box aria-hidden>
      <Typography variant="h6" sx={{ width: 260, maxWidth: "70%" }}>
        <Skeleton />
      </Typography>
      <Typography variant="body2" sx={{ width: 340, maxWidth: "90%" }}>
        <Skeleton />
      </Typography>
    </Box>
  );
}

/**
 * Matches a linked tile card: 40px `IconTile` + name/code + chevron, a strong
 * `SummaryLine` and a badge row (a tower card on Properties).
 */
export function TileCardSkeleton() {
  return (
    <AppCard aria-hidden sx={{ height: "100%" }}>
      <Stack spacing={2}>
        <Stack direction="row" spacing={1.5} sx={{ alignItems: "flex-start" }}>
          <Skeleton variant="rounded" width={40} height={40} />
          <Box sx={{ flexGrow: 1 }}>
            <Typography variant="subtitle2" sx={{ width: "60%" }}>
              <Skeleton />
            </Typography>
            <Typography variant="caption" component="p" sx={{ width: "30%" }}>
              <Skeleton />
            </Typography>
          </Box>
          <Skeleton variant="circular" width={24} height={24} />
        </Stack>
        <Stack direction="row" sx={{ justifyContent: "space-between", gap: 2 }}>
          <Typography variant="body2" sx={{ width: "35%" }}>
            <Skeleton />
          </Typography>
          <Typography variant="subtitle2" sx={{ width: "30%" }}>
            <Skeleton />
          </Typography>
        </Stack>
        <Stack direction="row" spacing={1}>
          <Skeleton variant="rounded" width={88} height={20} />
          <Skeleton variant="rounded" width={96} height={20} />
          <Skeleton variant="rounded" width={88} height={20} />
        </Stack>
      </Stack>
    </AppCard>
  );
}

/** Matches a `DataTable`: one toolbar row, a header band and 56px rows. */
export function PanelSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <AppCard aria-hidden component="section" sx={{ p: 0 }}>
      <Stack
        direction="row"
        sx={{ alignItems: "center", gap: 2, px: 2, py: 1.25, minHeight: 60, borderBottom: 1, borderColor: "divider" }}
      >
        <Typography variant="subtitle1" sx={{ width: 160 }}>
          <Skeleton />
        </Typography>
        <Box sx={{ flexGrow: 1 }} />
        <Skeleton variant="rounded" width={150} height={36} sx={{ borderRadius: 999, display: { xs: "none", sm: "block" } }} />
        <Skeleton variant="rounded" width={220} height={36} sx={{ borderRadius: 999, display: { xs: "none", sm: "block" } }} />
        <Skeleton variant="circular" width={36} height={36} />
        <Skeleton variant="circular" width={36} height={36} />
      </Stack>
      <Skeleton variant="rectangular" height={44} />
      {Array.from({ length: rows }, (_, i) => (
        <Stack
          key={i}
          direction="row"
          spacing={1.25}
          sx={{ alignItems: "center", height: 56, px: 2, borderBottom: 1, borderColor: "divider" }}
        >
          <Skeleton variant="circular" width={32} height={32} sx={{ flexShrink: 0 }} />
          <Box sx={{ flexGrow: 1, minWidth: 0 }}>
            <Typography variant="body2">
              <Skeleton width="30%" />
            </Typography>
            <Typography variant="caption">
              <Skeleton width="20%" />
            </Typography>
          </Box>
          <Skeleton variant="rounded" width={72} height={24} />
        </Stack>
      ))}
    </AppCard>
  );
}
