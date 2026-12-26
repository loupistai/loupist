import type { OnboardingState } from '../../../../shared/onboarding/onboarding-state-types'
import { LoupistWelcomeFlow } from './LoupistWelcomeFlow'

type OnboardingFlowProps = {
  onboarding: OnboardingState
  onOnboardingChange: (state: OnboardingState) => void
}

// Preserve the OnboardingFlow function name so golden-fresh-profile-terminal.spec.ts finds its stack frame.
export default function OnboardingFlow({
  onboarding,
  onOnboardingChange
}: OnboardingFlowProps): React.JSX.Element {
  return <LoupistWelcomeFlow onboarding={onboarding} onOnboardingChange={onOnboardingChange} />
}
