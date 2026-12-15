// suncalc2 ships without types: only what this adapter uses.
declare module 'suncalc2' {
    /**
     * Times of the sun's events on the given day, at the given place; an invalid Date when one does not happen
     *
     * @param date the day
     * @param latitude degrees north
     * @param longitude degrees east
     */
    export function getTimes(date: Date, latitude: number, longitude: number): Record<string, Date>;
}
