import type { UsageLimitsAllowance } from "@opencode/client/promise"
import { Menu } from "@opencode/ui/menu"
import { For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { Track } from "./dialog"
import { useUsageFormat } from "./format"
import { allowanceMeter, allowanceRows, windowKey, type AllowanceRow } from "./limits"
import "./allowance-meter.css"

// The 5-hour window: 2px dashes 2px apart that divide the meter's 26px evenly.
const DASHES = 7

const WIDTH = DASHES * 4 - 2

// The dashes stand taller than the 2px weekly line beneath them, 2px apart. An even total keeps the meter on whole
// pixels when the row centres it.
const DASH_HEIGHT = 4

const HEIGHT = DASH_HEIGHT + 4

/**
 * A provider's allowance on the model picker's provider row: its two shortest windows and the highest one in words,
 * opening every window and the way to the Usage dialog. Settings › Providers shows it too on the connected provider
 * row. It never shows in the composer.
 */
export function AllowanceMeter(props: { allowance: UsageLimitsAllowance; onViewAll: () => void }) {
  const language = useLanguage()
  const format = useUsageFormat()
  const meter = () => allowanceMeter(props.allowance)
  const rows = () => allowanceRows(props.allowance)

  const status = () => {
    const value = meter()

    if (value.kind === "limited") return language.t("usage.allowance.meter.resets", { time: format.clock(value.resetsAt) })

    return language.t("usage.allowance.used", { percent: Math.round(value.percent) })
  }

  const label = (row: AllowanceRow) => {
    const key = windowKey(row.id)

    return key ? language.t(key) : (row.name ?? row.id)
  }

  return (
    <Menu gutter={6} modal={false} placement="bottom-end">
      <Menu.Trigger
        as="button"
        type="button"
        data-slot="allowance-meter-trigger"
        data-state={meter().kind}
        aria-label={language.t("usage.allowance.meter.label", { plan: props.allowance.name, status: status() })}
      >
        <AllowanceMeterBars short={rows()[0]} long={rows()[1]} />
        <span class="truncate tabular-nums">{status()}</span>
      </Menu.Trigger>
      <Menu.Portal>
        {/* A menu like any other: the windows are rows that only report, then the way to the Usage dialog. Escape
            closes the menu, not the picker under it. */}
        <Menu.Content data-slot="allowance-meter-popover" data-owns-escape="">
          <Menu.Group>
            <Menu.GroupLabel>{props.allowance.name}</Menu.GroupLabel>
            <For each={rows()}>
              {(row) => (
                <div role="presentation">
                  <div data-component="menu-v2-item" data-appearance="compact">
                    <span data-slot="menu-v2-item-content" class="normal-nums">
                      {label(row)}
                    </span>
                    <span data-slot="menu-v2-item-shortcut" classList={{ "text-[var(--usage-reached)]!": row.limited }}>
                      {language.t("usage.allowance.used", { percent: Math.round(row.percent) })}
                    </span>
                  </div>
                  {/* The item's own insets, so the bar and reset time line up with its text. */}
                  <div class="flex flex-col gap-1.5 ps-3 pe-1.5 pb-2">
                    <Track fill={row.percent / 100} reached={row.limited} />
                    <span class="text-[11px] leading-4 font-[530] tracking-[0.05px] text-v2-text-text-faint">
                      {language.t("usage.allowance.resetsIn", { duration: format.duration(row.resetsAt) })}
                    </span>
                  </div>
                </div>
              )}
            </For>
          </Menu.Group>
          <Menu.Separator />
          <Menu.Item onSelect={props.onViewAll}>{language.t("usage.allowance.viewAll")}</Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu>
  )
}

/**
 * The 5-hour window as a dashed line over the weekly window as a solid one, so the two read apart without labels and
 * the shorter window, which moves in larger steps, gets the coarser mark. Both snap to whole pixels: the dashes fill to
 * the nearest dash, at least one while anything is used, and the solid fill rounds to a pixel.
 */
function AllowanceMeterBars(props: { short?: AllowanceRow; long?: AllowanceRow }) {
  const filled = () =>
    props.short && props.short.percent > 0
      ? Math.max(1, Math.round((Math.min(100, props.short.percent) / 100) * DASHES))
      : 0

  const longFill = () => Math.round((Math.min(100, props.long?.percent ?? 0) / 100) * WIDTH)

  // An SVG with crisp edges: the label beside it has a fractional width, so boxes would land between pixels and blur.
  return (
    <svg
      data-slot="allowance-meter-bars"
      width={WIDTH}
      height={props.long ? HEIGHT : DASH_HEIGHT}
      viewBox={`0 0 ${WIDTH} ${props.long ? HEIGHT : DASH_HEIGHT}`}
      aria-hidden="true"
    >
      <g data-limited={props.short?.limited ? "" : undefined}>
        <For each={Array.from({ length: DASHES }, (_, index) => index)}>
          {(index) => (
            <rect
              data-slot="allowance-meter-dash"
              data-filled={index < filled() ? "" : undefined}
              x={index * 4}
              y="0"
              width="2"
              height={DASH_HEIGHT}
            />
          )}
        </For>
      </g>
      <Show when={props.long}>
        {(long) => (
          <g data-limited={long().limited ? "" : undefined}>
            <rect data-slot="allowance-meter-dash" x="0" y={HEIGHT - 2} width={WIDTH} height="2" />
            <rect data-slot="allowance-meter-dash" data-filled="" x="0" y={HEIGHT - 2} width={longFill()} height="2" />
          </g>
        )}
      </Show>
    </svg>
  )
}
