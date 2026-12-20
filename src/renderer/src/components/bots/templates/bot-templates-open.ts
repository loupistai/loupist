import { appStoreActions } from '@/store/actions'

/** Opens Bot templates over the app, on `templateId` when given, else on the template it last showed. */
export function openBotTemplates(templateId?: string): void {
  appStoreActions.openModal('bot-templates', templateId ? { templateId } : {})
}
