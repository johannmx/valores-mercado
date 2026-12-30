import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import axios from 'axios';
import App from './App';
import { formatNumber } from './utils/market';

vi.mock('axios');
const mockedAxios = vi.mocked(axios, true);

// Suppress known Recharts warnings and exact string mismatch errors
const originalConsoleWarn = console.warn;
console.warn = (...args) => {
  if (typeof args[0] === 'string' && args[0].includes('The width(-1) and height(-1) of chart should be greater than 0')) {
    return;
  }
  if (typeof args[0] === 'string' && args[0].includes('The width(0) and height(0) of chart should be greater than 0')) {
    return;
  }
  originalConsoleWarn(...args);
};

// Suppress known Act warnings
const originalConsoleError = console.error;
console.error = (...args) => {
  if (typeof args[0] === 'string' && args[0].includes('was not wrapped in act')) {
    return;
  }
  originalConsoleError(...args);
};

describe('formatNumber utility', () => {
  it('handles null, undefined, and empty string', () => {
    expect(formatNumber(null)).toBe('');
    expect(formatNumber(undefined)).toBe('');
    expect(formatNumber('')).toBe('');
  });

  it('handles regular numbers', () => {
    expect(formatNumber(1000.5)).toBe('1.000,50');
    expect(formatNumber(42)).toBe('42,00');
    expect(formatNumber(0)).toBe('0,00');
  });

  it('handles string numbers', () => {
    expect(formatNumber('1234.56')).toBe('1.234,56');
    expect(formatNumber('0')).toBe('0,00');
  });

  it('handles non-numeric strings (NaN cases)', () => {
    expect(formatNumber('not a number')).toBe('not a number');
    expect(formatNumber('abc')).toBe('abc');
  });

  it('handles edge case formatting rounding', () => {
    expect(formatNumber(10.123)).toBe('10,12');
    expect(formatNumber(10.128)).toBe('10,13');
  });
});

describe('App component', () => {
  const mockMarketData = {
    timestamp: new Date().toISOString(),
    usd_oficial: 100,
    usd_oficial_compra: 95,
    usd_blue: 150,
    usd_blue_compra: 145,
    usd_mep: 140,
    usd_ccl: 145,
    usd_cripto: 148,
    usd_cripto_compra: 142,
    usd_tarjeta: 160,
    usd_wallbit: 155,
    usd_wallbit_compra: 149,
    ves_oficial: 35,
    ves_paralelo: 40,
    ves_eur_oficial: 38,
    ves_eur_paralelo: 44,
    uyu_venta: 40,
    uyu_compra: 38,
    clp_venta: 900,
    clp_compra: 880,
    brl_venta: 5,
    brl_compra: 4.8,
    eur_venta: 110,
    eur_compra: 105,
    changes: {
      usd_oficial_percent: 1,
      usd_blue_percent: -2,
    },
    api_status: {
      dolar_api_ar: true,
      dolar_api_ve: true,
    }
  };

  const mockHistoryData = [
    { timestamp: new Date(Date.now() - 3600000).toISOString(), usd_blue: 140, usd_oficial: 90 },
    { timestamp: new Date().toISOString(), usd_blue: 150, usd_oficial: 100 }
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mockedAxios.get.mockImplementation((url) => {
      if (url.includes('/api/rates')) {
        return Promise.resolve({ data: mockMarketData });
      }
      if (url.includes('/api/history')) {
        return Promise.resolve({ data: mockHistoryData });
      }
      return Promise.reject(new Error('not found'));
    });
  });

  it('renders loading state initially', async () => {
    render(<App />);
    expect(screen.getByText(/Sincronizando Mercados/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText(/Sincronizando Mercados/i)).not.toBeInTheDocument();
    });
  });

  it('renders main dashboard after data loads', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.queryByText(/Sincronizando Mercados/i)).not.toBeInTheDocument();
    });

    expect(screen.getByText('Market')).toBeInTheDocument();
    expect(screen.getByText('Dash')).toBeInTheDocument();

    expect(screen.getByText('Dólar Oficial')).toBeInTheDocument();
    expect(screen.getByText('$100,00')).toBeInTheDocument();
  });

  it('renders API error state', async () => {
    mockedAxios.get.mockImplementation(() => Promise.reject(new Error('Network Error')));

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Error de conexión con el servidor.')).toBeInTheDocument();
    });
  });

  it('renders different tabs and changes views', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.queryByText(/Sincronizando Mercados/i)).not.toBeInTheDocument();
    });

    expect(screen.getByText('Dólar Oficial')).toBeInTheDocument();

    const venezuelaTab = screen.getByRole('button', { name: /Venezuela/i });
    fireEvent.click(venezuelaTab);

    await waitFor(() => {
      expect(screen.getByText('Dólar Paralelo')).toBeInTheDocument();
    });

    expect(screen.getByText(/35,00/)).toBeInTheDocument();
    expect(screen.getAllByText(/VES/).length).toBeGreaterThan(0);

    const latamTab = screen.getByRole('button', { name: /LATAM/i });
    fireEvent.click(latamTab);

    await waitFor(() => {
      expect(screen.getByText('Peso Uruguayo')).toBeInTheDocument();
    });

    const calcTab = screen.getByRole('button', { name: /Calculadora/i });
    fireEvent.click(calcTab);

    await waitFor(() => {
      expect(screen.getByText('Conversor Rápido')).toBeInTheDocument();
    });

    const selectButton = screen.getByText('USD - Dólar USA');
    fireEvent.click(selectButton);

    const arsOption = screen.getByText('ARS - Dólar Oficial');
    fireEvent.click(arsOption);

    await waitFor(() => {
      expect(screen.getByText('ARS - Dólar Oficial')).toBeInTheDocument();
    });
  });

  it('switches calculator rates between Compra and Venta modes', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.queryByText(/Sincronizando Mercados/i)).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Calculadora/i }));

    await waitFor(() => {
      expect(screen.getByText('Conversor Rápido')).toBeInTheDocument();
    });

    // Default Compra mode uses buy-USD rates (usd_oficial=100, usd_wallbit=155)
    expect(screen.getByText('100,00')).toBeInTheDocument();
    expect(screen.getByText('155,00')).toBeInTheDocument();

    // Venezuela Euro outputs are displayed alongside VES rates
    expect(screen.getByText('Euro (Paralelo)')).toBeInTheDocument();
    expect(screen.getByText('Euro (Oficial)')).toBeInTheDocument();
    expect(screen.getByText('44,00')).toBeInTheDocument();
    expect(screen.getByText('38,00')).toBeInTheDocument();

    // Switch to Venta mode uses sell-USD rates (usd_oficial_compra=95, usd_wallbit_compra=149)
    fireEvent.click(screen.getByRole('button', { name: 'Venta' }));

    await waitFor(() => {
      expect(screen.getByText('95,00')).toBeInTheDocument();
      expect(screen.getByText('149,00')).toBeInTheDocument();
    });
  });

  it('tracks Umami events for theme, manual refresh, chart modal, footer link, API error, and debounced calculator amount', async () => {
    const trackMock = vi.fn();
    window.umami = { track: trackMock };

    render(<App />);

    await waitFor(() => {
      expect(screen.queryByText(/Sincronizando Mercados/i)).not.toBeInTheDocument();
    });

    // 1. Preferencia - Tema
    fireEvent.click(screen.getByTitle('Oscuro'));
    expect(trackMock).toHaveBeenCalledWith('Preferencia - Tema', { tema: 'dark' });

    // 2. Sincronizacion - Manual
    const refreshButton = document.querySelector('button svg.lucide-refresh-cw')?.closest('button');
    expect(refreshButton).not.toBeNull();
    fireEvent.click(refreshButton!);
    expect(trackMock).toHaveBeenCalledWith('Sincronizacion - Manual', { tab: 'Argentina' });

    // 3. Grafico - Historial 7d
    const expandButtons = screen.getAllByTitle('Ver Historial');
    fireEvent.click(expandButtons[0]);
    expect(trackMock).toHaveBeenCalledWith('Grafico - Historial 7d', {
      grafico: 'usd_oficial',
      titulo: 'Tendencia AR (Oficial)',
    });

    // 4. Footer - GitHub attribute
    const githubLink = document.querySelector('a[href="https://github.com/johannmx/valores-mercado"]');
    expect(githubLink).toHaveAttribute('data-umami-event', 'Footer - GitHub');

    // 5. Calculadora - Monto (debounced)
    fireEvent.click(screen.getByRole('button', { name: /Calculadora/i }));
    await waitFor(() => {
      expect(screen.getByText('Conversor Rápido')).toBeInTheDocument();
    });

    const amountInput = screen.getByPlaceholderText('0.00');
    fireEvent.change(amountInput, { target: { value: '250' } });

    await waitFor(
      () => {
        expect(trackMock).toHaveBeenCalledWith('Calculadora - Monto', {
          moneda: 'USD',
          modo: 'compra',
        });
      },
      { timeout: 2500 }
    );

    delete window.umami;
  });

  it('tracks Umami API error event and captures exception when fetching fails', async () => {
    const trackMock = vi.fn();
    const captureExceptionMock = vi.fn();
    window.umami = { track: trackMock, captureException: captureExceptionMock };
    const apiError = new Error('Network Error');
    mockedAxios.get.mockImplementation(() => Promise.reject(apiError));

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Error de conexión con el servidor.')).toBeInTheDocument();
    });

    expect(trackMock).toHaveBeenCalledWith('Error - API', { tab: 'Argentina' });
    expect(captureExceptionMock).toHaveBeenCalledWith(apiError, {
      tags: { feature: 'market-data' },
    });

    delete window.umami;
  });
});
