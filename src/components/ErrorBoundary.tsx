import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Pianotition UI error:', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          className="flex min-h-dvh w-full flex-col items-center justify-center bg-[#090C15] px-6 text-center text-[#EEF2FF]"
          style={{
            paddingTop: 'calc(var(--app-safe-top) + 16px)',
            paddingBottom: 'calc(var(--safe-bottom) + 16px)',
          }}
        >
          <div className="glass-dock max-w-md space-y-4 rounded-3xl p-6">
            <h1 className="text-lg font-bold text-white">Une erreur inattendue est survenue</h1>
            <p className="text-xs leading-relaxed text-slate-300">
              Vos partitions importées, favoris et réglages restent sauvegardés en toute sécurité sur cet appareil.
            </p>
            <button
              onClick={() => window.location.reload()}
              className="cobalt-pill rounded-full px-5 py-2.5 text-sm font-semibold transition hover:brightness-110"
            >
              Recharger Pianotition
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
