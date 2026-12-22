/** The one small loading circle: its arc grows and shrinks as it turns. Takes
 *  the text color. Do not draw one from borders: dark theme rules recolor the
 *  gap and it turns into a full ring that looks still. */
export default function Spinner({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg className={`app-spinner ${className}`} viewBox="0 0 48 48" aria-hidden="true">
      <circle className="app-spinner__track" cx="24" cy="24" r="20" />
      <circle className="app-spinner__arc" cx="24" cy="24" r="20" pathLength="100" />
    </svg>
  );
}
