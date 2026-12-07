import type { UsageLimitsBudget, UsageLimitsInfo } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { onMount } from "solid-js"
import { DialogLabRuntime, LAB_DIRECTORY, LAB_LOCKED_SERVER } from "@/lab/dialog-runtime"
import { DialogUsage, UsageDialogContent } from "./dialog"
import type { CurrentModel } from "./limits"

const today = new Date()

const resetsAt = Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)

const hour = 3_600_000

const opus = { providerID: "opencode", modelID: "claude-opus-5", name: "Claude Opus 5" }

const sonnet = { providerID: "opencode", modelID: "claude-sonnet-5", name: "Claude Sonnet 5" }

const budget = (input: Partial<UsageLimitsBudget> & Pick<UsageLimitsBudget, "id">): UsageLimitsBudget => ({
  limit: 150,
  spent: 0,
  scope: "each",
  per: "set",
  coverage: "all",
  models: [],
  vendors: [],
  picked: false,
  shared: false,
  resetsAt,
  ...input,
})

const anthropic = (spent: number) =>
  budget({ id: "anthropic", coverage: "models", vendors: ["Anthropic"], models: [opus, sonnet], spent })

const pool = (spent: number) => budget({ id: "pool", scope: "combined", shared: true, limit: 1_000, spent })

/** A MiniMax M Plan allowance, with the 5-hour and weekly windows the plan reports. */
const minimax = {
  providerID: "minimax-coding-plan",
  name: "MiniMax Token Plan",
  usageURL: "https://platform.minimax.io/console/usage",
  windows: [
    { id: "rolling", percent: 16, limited: false, resetsAt: Date.now() + 3 * hour },
    { id: "weekly", percent: 41, limited: false, resetsAt: Date.now() + 100 * hour },
  ],
}

const info = (budgets: UsageLimitsBudget[], go?: "available" | "limited"): UsageLimitsInfo => ({
  workspace: { id: "wrk_1", name: "Acme", usageURL: "https://opencode.ai/wrk_1/activity/overview" },
  allowances: go
    ? [
        {
          providerID: "opencode-go",
          name: "OpenCode Go",
          windows: [
            { id: "rolling", percent: go === "limited" ? 100 : 42, limited: go === "limited", resetsAt: Date.now() + 3 * hour },
            { id: "weekly", percent: 18, limited: false, resetsAt: Date.now() + 100 * hour },
            { id: "monthly", percent: 7, limited: false, resetsAt: Date.now() + 500 * hour },
          ],
        },
      ]
    : [],
  budgets,
})

function UsageLab(props: { info: UsageLimitsInfo; model?: CurrentModel; credits?: boolean }) {
  const dialog = useDialog()

  const open = () => void dialog.show(() => <UsageDialogContent {...props} onSwitchModel={() => {}} />)

  onMount(open)

  return (
    <div class="flex min-h-[560px] items-end justify-center">
      <Button variant="ghost-muted" onClick={open}>
        Usage
      </Button>
    </div>
  )
}

function LiveUsageLab() {
  const dialog = useDialog()

  const open = () => void dialog.show(() => <DialogUsage location={{ directory: LAB_DIRECTORY }} />)

  onMount(open)

  return (
    <div class="flex min-h-[320px] items-end justify-center">
      <Button variant="ghost-muted" onClick={open}>
        Usage
      </Button>
    </div>
  )
}

export default {
  title: "App/Dialogs/Usage",
  id: "app-dialog-usage",
}

export const Default = { render: () => <UsageLab info={info([anthropic(123.14), pool(394.57)], "available")} /> }

export const SignedOut = {
  render: () => (
    <DialogLabRuntime>
      <LiveUsageLab />
    </DialogLabRuntime>
  ),
}

export const PerModel = {
  render: () => (
    <UsageLab
      model={opus}
      info={info([
        budget({
          id: "each",
          coverage: "models",
          per: "model",
          limit: 20,
          spent: 20,
          picked: true,
          models: [
            { ...opus, spent: 20 },
            { ...sonnet, spent: 4.5 },
          ],
        }),
      ])}
    />
  ),
}

export const ModelBudgetReached = {
  render: () => <UsageLab model={opus} info={info([anthropic(150.42), pool(394.57)])} />,
}

export const WorkspaceBudgetReached = { render: () => <UsageLab info={info([anthropic(80), pool(1_000.12)])} /> }

export const OutOfCredits = { render: () => <UsageLab credits info={info([anthropic(80), pool(394.57)])} /> }

export const NoBudgets = { render: () => <UsageLab info={info([])} /> }

export const GoLimitReached = { render: () => <UsageLab info={info([pool(394.57)], "limited")} /> }

export const ProviderPlans = {
  render: () => (
    <UsageLab
      info={{
        allowances: [
          {
            providerID: "opencode-go",
            name: "OpenCode Go",
            usageURL: "https://opencode.ai/console/wrk_1/activity/overview",
            windows: [
              { id: "rolling", percent: 42, limited: false, resetsAt: Date.now() + 3 * hour },
              { id: "weekly", percent: 18, limited: false, resetsAt: Date.now() + 100 * hour },
            ],
          },
          minimax,
        ],
        budgets: [],
      }}
    />
  ),
}

export const LoadFailed = {
  render: () => (
    <DialogLabRuntime servers={[LAB_LOCKED_SERVER]}>
      <LiveUsageLab />
    </DialogLabRuntime>
  ),
}
