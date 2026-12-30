export type UmamiEventData = Record<string, string | number | boolean>;

export interface UmamiExceptionOptions {
  tags?: Record<string, string>;
}

declare global {
  interface Window {
    umami?: {
      track: (eventName: string, eventData?: UmamiEventData) => void;
      captureException?: (error: Error, options?: UmamiExceptionOptions) => void;
    };
  }
}

export const trackUmamiEvent = (eventName: string, eventData?: UmamiEventData): void => {
  if (typeof window !== 'undefined' && typeof window.umami?.track === 'function') {
    window.umami.track(eventName, eventData);
  }
};

export const captureUmamiException = (error: unknown, tags?: Record<string, string>): void => {
  if (typeof window !== 'undefined' && typeof window.umami?.captureException === 'function') {
    const normalizedError = error instanceof Error ? error : new Error(String(error));
    window.umami.captureException(normalizedError, tags ? { tags } : undefined);
  }
};
