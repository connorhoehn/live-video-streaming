import { MessageHandler, RoutedMessage } from '../../types';
import { Session } from '../../../connections/Session';

export class DiagnosticsHandler implements MessageHandler {
  handle(message: RoutedMessage, session: Session): void {
    switch (message.type) {
      case 'diagnostics.ping':
        this.handlePing(message, session);
        break;
      case 'diagnostics.status':
        this.handleStatus(message, session);
        break;
      case 'diagnostics.debug':
        this.handleDebug(message, session);
        break;
      default:
        // Silently ignore unknown message types
        break;
    }
  }

  private handlePing(_message: RoutedMessage, _session: Session): void {
    // Diagnostic ping — no-op. Callers observe the response via the router.
  }

  private handleStatus(_message: RoutedMessage, _session: Session): void {
    // Diagnostic status — no-op. Callers observe the response via the router.
  }

  private handleDebug(_message: RoutedMessage, _session: Session): void {
    // Diagnostic debug — no-op. Callers observe the response via the router.
  }
}
