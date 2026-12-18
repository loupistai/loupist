// @protected-copy scope=file
import { useTranslate } from '@/i18n/use-translate'

export function useProcessingLabels() {
  const t = useTranslate()
  return {
    sectionTitle: t('investment.processor.sectionTitle', 'AI extraction model'),
    choice: t('investment.processor.choice', 'World model'),
    unset: t('investment.processor.unset', 'Not set'),
    chat: t('investment.processor.chat', 'Chat agent'),
    hints: {
      unset: t(
        'investment.processor.unsetHint',
        'The chat agent saves facts directly and may suggest a dedicated model.'
      ),
      chat: t(
        'investment.processor.chatHint',
        'The chat agent saves facts directly without reminders.'
      ),
      model: t(
        'investment.processor.backgroundHint',
        'Chats with Knowledge on can send passages to this model and save facts automatically. Charges may apply.'
      )
    },
    approveBackground: t(
      'investment.processor.approveBackground',
      'Select a model again to let chats with Knowledge on send passages and save facts automatically. Charges may apply.'
    ),
    connect: t('investment.processor.connect', 'Connect an account to choose a dedicated model.'),
    unavailable: t('investment.processor.unavailable', 'Unavailable'),
    host: t('investment.processor.host', 'Check access to the local host and reopen settings.'),
    account: t(
      'investment.processor.account',
      'Check the connected account and select a model again.'
    ),
    model: t(
      'investment.processor.model',
      'The saved model is unavailable. Choose another model or use the chat agent.'
    ),
    stale: t(
      'investment.processor.stale',
      'Could not save the model. Reopen settings and try again.'
    )
  }
}
export type ProcessingLabels = ReturnType<typeof useProcessingLabels>
