import { describe, beforeEach, afterEach, it, expect } from "vitest";
import { inject, TestBed } from "@angular/core/testing";
import { provideHttpClient } from "@angular/common/http";
import { HttpTestingController, provideHttpClientTesting } from "@angular/common/http/testing";

import { BusStopsService } from "./bus-stops.service";
import { Urls } from "../urls";
import type { Bounds } from "../models";

describe("BusStopsService", () => {
    beforeEach(() => {
        TestBed.configureTestingModule({
            providers: [
                BusStopsService,
                provideHttpClient(),
                provideHttpClientTesting()
            ]
        });
    });

    afterEach(inject([HttpTestingController], (httpMock: HttpTestingController) => {
        httpMock.verify();
    }));

    it("should get today's date in Israel, which is already tomorrow in UTC late at night", () => {
        expect(BusStopsService.getToday(new Date("2026-12-14T22:30:00Z"))).toBe("2026-12-15");
        expect(BusStopsService.getToday(new Date("2026-12-14T12:00:00Z"))).toBe("2026-12-14");
    });

    it("should strip the direction code off the destination", () => {
        expect(BusStopsService.getDestination("ת.מרכזית תל אביב קומה 7/רציפים-תל אביב יפו<->מסוף משה ארנס/הורדה-פתח תקווה-20"))
            .toBe("מסוף משה ארנס/הורדה-פתח תקווה");
        expect(BusStopsService.getDestination("ירושלים-ירושלים<->מודיעין-מודיעין מכבים רעות-1#")).toBe("מודיעין-מודיעין מכבים רעות");
        expect(BusStopsService.getDestination("ירושלים-ירושלים<->בית שמש-בית שמש-2א")).toBe("בית שמש-בית שמש");
    });

    it("should keep a destination that has no direction code", () => {
        expect(BusStopsService.getDestination("תחנה-הרצליה<->תחנה-באר שבע")).toBe("תחנה-באר שבע");
    });

    it("should load the stops from overpass and convert them to points of interest", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const promise = service.getStops(createBounds());

            const request = httpMock.expectOne(Urls.overpassApi);
            expect(request.request.method).toBe("POST");
            expect(request.request.body).toContain("node[highway=bus_stop][ref]");
            request.flush({
                elements: [
                    createNode("21521", "יגאל אלון/יצחק שדה", { "name:en": "Yigal Alon/Yitzhak Sadeh" }),
                    createNode("21289;21290", "אסותא/יגאל אלון"),
                    createNode("unknown", "No code")
                ]
            });
            const stops = await promise;

            expect(stops.map(s => s.properties.identifier)).toEqual(["21521", "21289"]);
            const stop = stops[0];
            expect(stop.properties.poiId).toBe("BusStop_21521");
            expect(stop.properties.poiSource).toBe("BusStop");
            expect(stop.properties.poiIcon).toBe("icon-bus");
            expect(stop.properties.poiGeolocation).toEqual({ lat: 32.065, lng: 34.792 });
            expect(stop.properties["name:en"]).toBe("Yigal Alon/Yitzhak Sadeh");
            expect(stop.geometry.coordinates).toEqual([34.792, 32.065]);
        }
    ));

    it("should not load the same area twice", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const firstPromise = service.getStops(createBounds());
            httpMock.expectOne(Urls.overpassApi).flush({ elements: [createNode("21521", "Stop")] });
            await firstPromise;

            const stops = await service.getStops(createBounds());

            httpMock.expectNone(Urls.overpassApi);
            expect(stops.length).toBe(1);
        }
    ));

    it("should load an area again after it failed to load", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const firstPromise = service.getStops(createBounds());
            httpMock.expectOne(Urls.overpassApi).flush("error", { status: 500, statusText: "Server Error" });
            await expect(firstPromise).rejects.toBeDefined();

            const secondPromise = service.getStops(createBounds());
            httpMock.expectOne(Urls.overpassApi).flush({ elements: [createNode("21521", "Stop")] });

            expect((await secondPromise).length).toBe(1);
        }
    ));

    it("should get a stop that was not loaded with the map by its code", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const promise = service.getStop("21521");

            const request = httpMock.expectOne(Urls.overpassApi);
            expect(request.request.body).toContain("[ref=\"21521\"]");
            request.flush({ elements: [createNode("21521", "Stop")] });

            expect((await promise).properties.identifier).toBe("21521");
        }
    ));

    it("should fail to get a stop that does not exist", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const promise = service.getStop("1");
            httpMock.expectOne(Urls.overpassApi).flush({ elements: [] });

            await expect(promise).rejects.toThrow();
        }
    ));

    it("should have no departures for a stop that is not in the timetable of that date", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const promise = service.getDepartures("21521", "2026-12-13", "2026-12-14");

            httpMock.expectOne(r => r.url === Urls.strideStops).flush([]);

            expect(await promise).toEqual({ lines: [], timetableDate: "2026-12-13" });
            httpMock.expectNone(r => r.url === Urls.strideRideStops);
        }
    ));

    it("should get the departures of a date grouped by line", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const promise = service.getDepartures("21521", "2026-12-14", "2026-12-14");

            const stopRequest = httpMock.expectOne(r => r.url === Urls.strideStops);
            expect(stopRequest.request.params.get("code")).toBe("21521");
            stopRequest.flush([{ id: 51106832 }]);
            await flushPromises();
            const departuresRequest = httpMock.expectOne(r => r.url === Urls.strideRideStops);
            expect(departuresRequest.request.params.get("gtfs_stop_ids")).toBe("51106832");
            expect(departuresRequest.request.params.get("arrival_time_from")).toBe("2026-12-13T20:00:00.000Z");
            expect(departuresRequest.request.params.get("arrival_time_to")).toBe("2026-12-15T12:00:00.000Z");
            departuresRequest.flush([
                createRideStop("51", "2026-12-14T11:03:00+00:00", "מסוף משה ארנס/הורדה-פתח תקווה-20"),
                createRideStop("7", "2026-12-14T11:11:00+00:00", "ת. רכבת אוניברסיטה/הורדה-תל אביב יפו-20"),
                createRideStop("51", "2026-12-14T10:52:00+00:00", "מסוף משה ארנס/הורדה-פתח תקווה-20"),
                createRideStop("7", "2026-12-14T11:01:00+00:00", "ת. רכבת אוניברסיטה/הורדה-תל אביב יפו-20"),
                createRideStop("51", "2026-12-14T12:00:00+00:00", "מסוף משה ארנס/הורדה-פתח תקווה-20", 1)
            ]);
            const departures = await promise;

            expect(departures.timetableDate).toBe("2026-12-14");
            const lines = departures.lines;
            expect(lines.map(l => l.line)).toEqual(["7", "51"]);
            expect(lines[1]).toEqual({
                line: "51",
                operator: "דן",
                destination: "מסוף משה ארנס/הורדה-פתח תקווה",
                times: [new Date("2026-12-14T10:52:00Z"), new Date("2026-12-14T11:03:00Z")]
            });
        }
    ));

    it("should separate departures of the same line number that head to different destinations", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const promise = service.getDepartures("21521", "2026-12-14", "2026-12-14");
            httpMock.expectOne(r => r.url === Urls.strideStops).flush([{ id: 1 }]);
            await flushPromises();
            httpMock.expectOne(r => r.url === Urls.strideRideStops).flush([
                createRideStop("5", "2026-12-14T10:00:00+00:00", "א-תל אביב יפו-10"),
                createRideStop("5", "2026-12-14T10:10:00+00:00", "ב-רמת גן-20")
            ]);

            expect((await promise).lines.map(l => l.destination)).toEqual(["א-תל אביב יפו", "ב-רמת גן"]);
        }
    ));

    it("should estimate the departures of a future date from the latest timetable of the same weekday", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const promise = service.getDepartures("21521", "2026-12-19", "2026-12-14");

            const stopRequest = httpMock.expectOne(r => r.url === Urls.strideStops);
            stopRequest.flush([{ id: 1 }]);
            await flushPromises();
            httpMock.expectOne(r => r.url === Urls.strideRideStops).flush([
                createRideStop("51", "2026-12-12T10:52:00+00:00", "מסוף משה ארנס/הורדה-פתח תקווה-20")
            ]);
            const departures = await promise;

            expect(departures.timetableDate).toBe("2026-12-12");
            expect(departures.lines[0].times).toEqual([new Date("2026-12-19T10:52:00Z")]);
        }
    ));

    it("should estimate a future date on today's weekday from today's timetable", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const promise = service.getDepartures("21521", "2026-12-28", "2026-12-14");

            const stopRequest = httpMock.expectOne(r => r.url === Urls.strideStops);
            stopRequest.flush([]);
            await flushPromises();
            httpMock.expectOne(r => r.url === Urls.strideStops).flush([]);

            expect((await promise).lines).toEqual([]);
        }
    ));

    it("should estimate a future date from the week before when the stop is not in the latest timetable", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const promise = service.getDepartures("21521", "2026-12-21", "2026-12-14");

            httpMock.expectOne(r => r.url === Urls.strideRideStops).flush([
                createRideStop("51", "2026-12-07T10:52:00+00:00", "מסוף משה ארנס/הורדה-פתח תקווה-20")
            ]);
            const departures = await promise;

            expect(departures.timetableDate).toBe("2026-12-07");
            expect(departures.lines[0].times).toEqual([new Date("2026-12-21T10:52:00Z")]);
        }
    ));

    it("should keep the time on the clock in Israel when daylight saving time starts in between", inject([BusStopsService, HttpTestingController],
        async (service: BusStopsService, httpMock: HttpTestingController) => {
            const promise = service.getDepartures("21521", "2027-03-31", "2027-03-24");

            httpMock.expectOne(r => r.url === Urls.strideStops).flush([{ id: 1 }]);
            await flushPromises();
            httpMock.expectOne(r => r.url === Urls.strideRideStops).flush([
                createRideStop("51", "2027-03-24T08:00:00+02:00", "מסוף משה ארנס/הורדה-פתח תקווה-20")
            ]);

            expect((await promise).lines[0].times).toEqual([new Date("2027-03-31T08:00:00+03:00")]);
        }
    ));
});

function flushPromises(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve));
}

function createBounds(): Bounds {
    return {
        northEast: { lat: 32.07, lng: 34.8 },
        southWest: { lat: 32.06, lng: 34.785 }
    };
}

function createNode(ref: string, name: string, extraTags: Record<string, string> = {}) {
    return {
        type: "node",
        id: 1,
        lat: 32.065,
        lon: 34.792,
        tags: { highway: "bus_stop", ref, name, ...extraTags }
    };
}

function createRideStop(line: string, departureTime: string, destination: string, pickupType = 0) {
    return {
        departure_time: departureTime,
        pickup_type: pickupType,
        gtfs_route__route_short_name: line,
        gtfs_route__route_long_name: "origin-city<->" + destination,
        gtfs_route__agency_name: "דן"
    };
}
