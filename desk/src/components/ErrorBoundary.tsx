// Never a blank screen: if a page throws while drawing, show a calm line with
// a way back instead. Keyed by route in the layout, so moving on clears it.
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { appHref } from '../lib/href';

interface Props { children: ReactNode; where?: string }
interface State { error: Error | null }

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`Desk error${this.props.where ? ` in ${this.props.where}` : ''}:`, error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash" role="alert">
        <h2>This screen hit a snag.</h2>
        <p className="muted">The box and the team are fine; only this view failed to draw. {error.message && <span className="mono small">({error.message})</span>}</p>
        <div className="row">
          <button className="btn btn-primary" onClick={() => this.setState({ error: null })}>Try again</button>
          <a className="btn" href={appHref('/')}>Home</a>
          <button className="btn btn-quiet" onClick={() => location.reload()}>Reload the desk</button>
        </div>
      </div>
    );
  }
}
