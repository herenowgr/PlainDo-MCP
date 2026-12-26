export function createCollectionDateFormatter(timezone?: string): Intl.DateTimeFormat {
  if (timezone && /^[+-]/.test(timezone)) {
    throw new Error('--timezone must be an IANA time zone, such as Europe/Athens.');
  }

  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch (error) {
    if (error instanceof RangeError) {
      throw new Error('--timezone must be an IANA time zone, such as Europe/Athens.');
    }
    throw error;
  }
}

export function collectionDate(formatter: Intl.DateTimeFormat, now: Date = new Date()) {
  const parts = formatter.formatToParts(now);
  const year = parts.find((part) => part.type === 'year')!.value.padStart(4, '0');
  const month = parts.find((part) => part.type === 'month')!.value;
  const day = parts.find((part) => part.type === 'day')!.value;

  return {
    today: `${year}-${month}-${day}`,
    timezone: formatter.resolvedOptions().timeZone,
  };
}
