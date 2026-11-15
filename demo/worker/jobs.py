import time


class Reconciler:
    def run(self, batch):
        for item in batch:
            self.reconcile(item)


def monthly_report():
    return time.time()
