/** A list whose request failed, which must not read as an empty list. */
export default function LoadFailed({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="grid min-h-0 flex-1 place-content-center justify-items-center gap-3 p-10">
      <p className="text-xs font-medium text-zinc-700">{message}</p>
      <button
        type="button"
        onClick={onRetry}
        className="m3-btn m3-btn-outlined h-8 cursor-pointer px-3 text-xs"
      >
        Try again
      </button>
    </div>
  );
}
