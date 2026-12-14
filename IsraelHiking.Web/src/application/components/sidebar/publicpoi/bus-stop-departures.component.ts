import { Component, computed, effect, inject, input, signal } from "@angular/core";
import { Dir } from "@angular/cdk/bidi";
import { MatProgressSpinner } from "@angular/material/progress-spinner";

import { BusStopsService, BusLineDepartures } from "../../../services/bus-stops.service";
import { ResourcesService } from "../../../services/resources.service";
import { Urls } from "../../../urls";

@Component({
    selector: "bus-stop-departures",
    templateUrl: "./bus-stop-departures.component.html",
    imports: [Dir, MatProgressSpinner]
})
export class BusStopDeparturesComponent {
    public readonly stopCode = input.required<string>();

    public readonly today = BusStopsService.getToday();
    public readonly date = signal(this.today);
    public readonly lines = signal<BusLineDepartures[]>([]);
    public readonly timetableDate = signal(this.today);
    public readonly isLoading = signal(false);
    public readonly hasError = signal(false);
    public readonly lineColor = BusStopsService.ICON_COLOR;
    public readonly timetableSourceUrl = Urls.stride + "docs";

    public readonly resources = inject(ResourcesService);

    private readonly busStopsService = inject(BusStopsService);

    private readonly timeFormat = new Intl.DateTimeFormat("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZone: BusStopsService.TIME_ZONE
    });

    /**
     * Counts the loads, so that a slow answer for a stop or a date that is no longer shown does not
     * replace the answer for the one that is.
     */
    private loadCounter = 0;

    constructor() {
        effect(() => this.load(this.stopCode(), this.date()));
    }

    private async load(code: string, date: string) {
        const loadId = ++this.loadCounter;
        this.isLoading.set(true);
        this.hasError.set(false);
        try {
            const departures = await this.busStopsService.getDepartures(code, date);
            if (loadId === this.loadCounter) {
                this.lines.set(departures.lines);
                this.timetableDate.set(departures.timetableDate);
            }
        } catch {
            if (loadId === this.loadCounter) {
                this.lines.set([]);
                this.timetableDate.set(date);
                this.hasError.set(true);
            }
        } finally {
            if (loadId === this.loadCounter) {
                this.isLoading.set(false);
            }
        }
    }

    /**
     * Departures of a future date are taken from another date's timetable, and a holiday or a change
     * of schedule in between would make them wrong - so they are marked as an estimate.
     */
    public readonly estimateNotice = computed(() => {
        if (this.timetableDate() === this.date()) {
            return null;
        }
        const timetableDate = new Intl.DateTimeFormat(this.resources.getCurrentLanguageCodeSimplified(), {
            weekday: "long",
            day: "numeric",
            month: "numeric",
            year: "numeric",
            timeZone: "UTC"
        }).format(new Date(`${this.timetableDate()}T00:00:00Z`));
        return this.resources.estimatedFromTheTimetableOf.replace("{{date}}", timetableDate);
    });

    public setDate(value: string) {
        if (value) {
            this.date.set(value);
        }
    }

    public formatTime(time: Date): string {
        return this.timeFormat.format(time);
    }

    public isPast(time: Date): boolean {
        return time.getTime() < Date.now();
    }
}
