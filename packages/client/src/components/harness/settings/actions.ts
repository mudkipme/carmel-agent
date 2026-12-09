import { useAsyncAction } from "@/hooks/use-ui-helpers";
import { confirmAction } from "@/lib/action-dialogs";
import { errorMessage, showError } from "@/lib/errors";

export function useRefreshAction(refresh: () => Promise<unknown>) {
  const action = useAsyncAction();
  const act = <T>(op: () => Promise<T>, fallback: string) =>
    action.run(async () => {
      try {
        const res = await op();
        await refresh();
        return res;
      } catch (err) {
        throw new Error(errorMessage(err, fallback));
      }
    });
  return { ...action, act };
}

export async function confirmRun(
  [title, description, actionLabel]: [string, string, string],
  op: () => Promise<unknown>,
  errTitle?: string,
) {
  if (!(await confirmAction({ title, description, actionLabel }))) return false;
  try {
    await op();
    return true;
  } catch (error) {
    if (errTitle) showError(errTitle, error);
    return false;
  }
}
