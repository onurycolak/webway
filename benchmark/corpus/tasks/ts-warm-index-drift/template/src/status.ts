export const isFailureStatus = (status: number): boolean => status >= 500

export const statusClass = (status: number): string => Math.floor(status / 100) + 'xx'
