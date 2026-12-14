import { HttpClient } from "@angular/common/http";
import { inject, Service } from "@angular/core";
import { firstValueFrom, timeout } from "rxjs";

import { SpatialHelper } from "./spatial.helper";
import { GeoJSONUtils } from "./geojson-utils";
import { Urls } from "../urls";
import type { Bounds } from "../models";
import type { PoiProperties } from "./osm-tags.service";

type OverpassNode = {
    lat: number;
    lon: number;
    tags: Record<string, string>;
};

type StrideStop = {
    id: number;
};

type StrideRideStop = {
    departure_time: string;
    pickup_type: number | null;
    gtfs_route__route_short_name: string;
    gtfs_route__route_long_name: string;
    gtfs_route__agency_name: string;
};

/**
 * The departures of one line from a stop, a line being a number that heads to a destination -
 * the same number heading the other way is a different line.
 */
export type BusLineDepartures = {
    line: string;
    operator: string;
    destination: string;
    times: Date[];
};

/**
 * The departures from a stop on a date, and the date whose timetable they were taken from - which
 * is a different date when the requested one is in the future and has no timetable of its own.
 */
export type BusStopDepartures = {
    lines: BusLineDepartures[];
    timetableDate: string;
};

/**
 * The public transport stops and their timetables.
 *
 * The stops are read from OpenStreetMap, where a bus stop in Israel carries its stop code in its ref
 * tag - the Open Bus Stride API that has the timetable can not be queried by area, and listing all of
 * its stops takes it over half a minute. The timetable is then read from Stride by that stop code.
 */
@Service()
export class BusStopsService {
    public static readonly SOURCE = "BusStop";
    public static readonly MIN_ZOOM = 14;
    public static readonly ICON_COLOR = "#6a1b9a";

    /** Times and dates in a timetable are those of Israel, wherever the device happens to be. */
    public static readonly TIME_ZONE = "Asia/Jerusalem";

    /**
     * The zoom of the tiles the stops are loaded by - large enough that a map at
     * {@link MIN_ZOOM} is covered by a handful of them.
     */
    private static readonly TILES_ZOOM = 13;
    private static readonly ISRAEL_BBOX = "29.4,34.2,33.4,35.95";
    private static readonly OVERPASS_TIMEOUT = 20000;
    private static readonly STRIDE_TIMEOUT = 30000;
    private static readonly MAX_DEPARTURES = 5000;
    private static readonly DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;

    private readonly httpClient = inject(HttpClient);

    private readonly stops = new Map<string, GeoJSON.Feature<GeoJSON.Point, PoiProperties>>();
    private readonly loadedTiles = new Set<string>();

    /**
     * Today's date in Israel as yyyy-MM-dd, which is also the last date that has a timetable -
     * Stride keeps a copy of each day's schedule but not of the schedule published for the days ahead.
     */
    public static getToday(now = new Date()): string {
        return new Intl.DateTimeFormat("en-CA", { timeZone: BusStopsService.TIME_ZONE }).format(now);
    }

    /**
     * The stops in the given bounds, loading the tiles around them that were not loaded before.
     */
    public async getStops(bounds: Bounds): Promise<GeoJSON.Feature<GeoJSON.Point, PoiProperties>[]> {
        const tileKeys = SpatialHelper.getTileKeysInBounds(bounds, BusStopsService.TILES_ZOOM);
        const missingTileKeys = tileKeys.filter(k => !this.loadedTiles.has(k));
        if (missingTileKeys.length > 0) {
            const nodes = await this.queryOverpass(`node[highway=bus_stop][ref](${this.getTilesBbox(missingTileKeys)});`);
            for (const node of nodes) {
                this.addStop(node);
            }
            missingTileKeys.forEach(k => this.loadedTiles.add(k));
        }
        const visibleTileKeys = new Set(tileKeys);
        return [...this.stops.values()].filter(stop => visibleTileKeys.has(this.getTileKey(stop.geometry.coordinates)));
    }

    /**
     * The stop with the given code, for when one is opened from a link rather than from the map.
     */
    public async getStop(code: string): Promise<GeoJSON.Feature<GeoJSON.Point, PoiProperties>> {
        if (!this.stops.has(code)) {
            const nodes = await this.queryOverpass(`node[highway=bus_stop][ref="${code}"](${BusStopsService.ISRAEL_BBOX});`);
            nodes.forEach(node => this.addStop(node));
        }
        const stop = this.stops.get(code);
        if (stop == null) {
            throw new Error(`Bus stop ${code} not found`);
        }
        return stop;
    }

    /**
     * The departures from a stop on the given date, grouped by line. A date after today has no
     * timetable yet, so it gets that of the latest date up to today that falls on the same weekday,
     * or of the week before that when the stop is not in it - the timetable of a day may be published
     * only after the day has started.
     * @param code the stop code
     * @param date a date in Israel, as yyyy-MM-dd
     * @param today today's date in Israel, as yyyy-MM-dd
     */
    public async getDepartures(code: string, date: string, today = BusStopsService.getToday()): Promise<BusStopDepartures> {
        if (date <= today) {
            return { lines: await this.getTimetable(code, date) ?? [], timetableDate: date };
        }
        const daysSinceSameWeekday = (BusStopsService.toDayNumber(date) - BusStopsService.toDayNumber(today)) % 7;
        let timetableDate = BusStopsService.addDays(today, daysSinceSameWeekday === 0 ? 0 : daysSinceSameWeekday - 7);
        let lines = await this.getTimetable(code, timetableDate);
        if (lines == null) {
            timetableDate = BusStopsService.addDays(timetableDate, -7);
            lines = await this.getTimetable(code, timetableDate);
        }
        const days = BusStopsService.toDayNumber(date) - BusStopsService.toDayNumber(timetableDate);
        for (const line of lines ?? []) {
            line.times = line.times.map(time => BusStopsService.moveByDays(time, days));
        }
        return { lines: lines ?? [], timetableDate };
    }

    /**
     * The departures of the date's own timetable, or null when the stop is not in that timetable.
     */
    private async getTimetable(code: string, date: string): Promise<BusLineDepartures[] | null> {
        const stops = await firstValueFrom(this.httpClient.get<StrideStop[]>(Urls.strideStops, {
            params: { code, limit: 1 }
        }).pipe(timeout(BusStopsService.STRIDE_TIMEOUT)));
        if (stops.length === 0) {
            return null;
        }
        const { from, to } = this.getScheduleDayRange(date);
        const rideStops = await firstValueFrom(this.httpClient.get<StrideRideStop[]>(Urls.strideRideStops, {
            params: {
                gtfs_stop_ids: stops[0].id,
                arrival_time_from: from,
                arrival_time_to: to,
                order_by: "departure_time",
                limit: BusStopsService.MAX_DEPARTURES
            }
        }).pipe(timeout(BusStopsService.STRIDE_TIMEOUT)));
        return this.groupByLine(rideStops.filter(r => r.pickup_type !== 1));
    }

    /**
     * Stride requires a time range along with the stop, but the stop it is given belongs to a single
     * day's schedule, so a range that is wider than that day loses nothing - and it has to be wider,
     * since a ride that starts late at night reaches its stops after midnight.
     */
    private getScheduleDayRange(date: string): { from: string; to: string } {
        const midnightUtc = new Date(`${date}T00:00:00Z`).getTime();
        const hour = 60 * 60 * 1000;
        return {
            from: new Date(midnightUtc - 4 * hour).toISOString(),
            to: new Date(midnightUtc + 36 * hour).toISOString()
        };
    }

    private groupByLine(rideStops: StrideRideStop[]): BusLineDepartures[] {
        const lines = new Map<string, BusLineDepartures>();
        for (const rideStop of rideStops) {
            const destination = BusStopsService.getDestination(rideStop.gtfs_route__route_long_name);
            const key = [rideStop.gtfs_route__route_short_name, rideStop.gtfs_route__agency_name, destination].join("|");
            if (!lines.has(key)) {
                lines.set(key, {
                    line: rideStop.gtfs_route__route_short_name,
                    operator: rideStop.gtfs_route__agency_name,
                    destination,
                    times: []
                });
            }
            lines.get(key).times.push(new Date(rideStop.departure_time));
        }
        const groups = [...lines.values()];
        groups.forEach(g => g.times.sort((a, b) => a.getTime() - b.getTime()));
        return groups.sort((a, b) => a.line.localeCompare(b.line, undefined, { numeric: true }) ||
            a.destination.localeCompare(b.destination));
    }

    /** The number of days since the epoch, for a yyyy-MM-dd date. */
    private static toDayNumber(date: string): number {
        return Date.parse(`${date}T00:00:00Z`) / BusStopsService.DAY_IN_MILLISECONDS;
    }

    private static addDays(date: string, days: number): string {
        return new Date(Date.parse(`${date}T00:00:00Z`) + days * BusStopsService.DAY_IN_MILLISECONDS).toISOString().substring(0, 10);
    }

    /**
     * Moves a departure to another date at the same time on the clock in Israel, which is not the same
     * number of hours away when daylight saving time starts or ends in between.
     */
    private static moveByDays(time: Date, days: number): Date {
        const moved = new Date(time.getTime() + days * BusStopsService.DAY_IN_MILLISECONDS);
        const offsetChange = BusStopsService.getOffsetInMinutes(time) - BusStopsService.getOffsetInMinutes(moved);
        return new Date(moved.getTime() + offsetChange * 60 * 1000);
    }

    private static getOffsetInMinutes(time: Date): number {
        const offset = new Intl.DateTimeFormat("en-US", { timeZone: BusStopsService.TIME_ZONE, timeZoneName: "longOffset" })
            .formatToParts(time).find(p => p.type === "timeZoneName").value;
        const match = offset.match(/GMT([+-])(\d{2}):(\d{2})/);
        if (match == null) {
            return 0;
        }
        return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
    }

    /**
     * A route's long name is "origin-city<->destination-city", followed by a direction and alternative
     * code such as "-1#" or "-20" that means nothing to a passenger.
     */
    public static getDestination(routeLongName: string): string {
        const parts = (routeLongName ?? "").split("<->");
        return parts[parts.length - 1].replace(/-\d[\d#א-ת]*$/, "");
    }

    private async queryOverpass(query: string): Promise<OverpassNode[]> {
        const response = await firstValueFrom(this.httpClient.post<{ elements: OverpassNode[] }>(Urls.overpassApi,
            `[out:json][timeout:15];${query}out;`).pipe(timeout(BusStopsService.OVERPASS_TIMEOUT)));
        return response.elements;
    }

    /**
     * A bus stop's ref is usually its stop code alone, but a few are tagged with several codes at once.
     */
    private addStop(node: OverpassNode) {
        const code = node.tags.ref.split(";")[0].trim();
        if (!/^\d+$/.test(code)) {
            return;
        }
        const names = Object.fromEntries(Object.entries(node.tags).filter(([key]) => key === "name" || key.startsWith("name:")));
        const feature: GeoJSON.Feature<GeoJSON.Point, PoiProperties> = {
            type: "Feature",
            geometry: {
                type: "Point",
                coordinates: [node.lon, node.lat]
            },
            properties: {
                ...names,
                poiSource: BusStopsService.SOURCE,
                poiId: `${BusStopsService.SOURCE}_${code}`,
                identifier: code,
                poiIcon: "icon-bus",
                poiIconColor: BusStopsService.ICON_COLOR,
                poiCategory: "Other"
            } as PoiProperties
        };
        GeoJSONUtils.setLocation(feature, { lat: node.lat, lng: node.lon });
        this.stops.set(code, feature);
    }

    private getTileKey(coordinates: GeoJSON.Position): string {
        const tile = SpatialHelper.toTile(SpatialHelper.toLatLng(coordinates), BusStopsService.TILES_ZOOM);
        return `${Math.floor(tile.x)}-${Math.floor(tile.y)}`;
    }

    /** The overpass bbox, south,west,north,east, that covers all the given tiles. */
    private getTilesBbox(tileKeys: string[]): string {
        const tiles = tileKeys.map(k => k.split("-").map(Number));
        const xs = tiles.map(t => t[0]);
        const ys = tiles.map(t => t[1]);
        const northWest = SpatialHelper.fromTile({ x: Math.min(...xs), y: Math.min(...ys) }, BusStopsService.TILES_ZOOM);
        const southEast = SpatialHelper.fromTile({ x: Math.max(...xs) + 1, y: Math.max(...ys) + 1 }, BusStopsService.TILES_ZOOM);
        return `${southEast.lat},${northWest.lng},${northWest.lat},${southEast.lng}`;
    }
}
