// OWNER: onboarding agent. Renders store.toast (bottom-center pill). Click to dismiss.
import { CheckCircle, WarningCircle, X } from "@phosphor-icons/react";
import { useApp } from "../../store/app";
import "./Toast.css";

export function Toast() {
  const toast = useApp((s) => s.toast);
  if (!toast) return null;
  const error = toast.kind === "error";
  return (
    <div
      key={toast.id}
      className={`ui-toast fb-toast${error ? " ui-toast--error" : ""}`}
      role={error ? "alert" : "status"}
      aria-live={error ? "assertive" : "polite"}
      onClick={() => useApp.setState({ toast: null })}
      title="Dismiss"
    >
      {error
        ? <WarningCircle size={16} weight="fill" className="fb-toast__icon fb-toast__icon--error" />
        : <CheckCircle size={16} weight="fill" className="fb-toast__icon" />}
      <span className="fb-toast__msg">{toast.message}</span>
      <X size={12} weight="bold" className="fb-toast__close" />
    </div>
  );
}
