package com.curechen.todo.sync;

import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/sync")
public class SyncController {

  private final SyncService syncService;

  public SyncController(SyncService syncService) {
    this.syncService = syncService;
  }

  @PostMapping("/push")
  public SyncService.PushResponse push(Authentication auth, @RequestBody SyncService.PushRequest req) {
    return syncService.push((String) auth.getPrincipal(), req);
  }

  @GetMapping("/changes")
  public SyncService.ChangesResponse changes(Authentication auth,
                                             @RequestParam(name = "after_seq", defaultValue = "0") long afterSeq,
                                             @RequestParam(name = "limit", defaultValue = "200") int limit) {
    return syncService.changes((String) auth.getPrincipal(), afterSeq, limit);
  }

  @GetMapping("/snapshot")
  public SyncService.SnapshotResponse snapshot(Authentication auth,
                                               @RequestParam String entity,
                                               @RequestParam(name = "after_id", required = false) String afterId,
                                               @RequestParam(name = "limit", defaultValue = "200") int limit) {
    return syncService.snapshot((String) auth.getPrincipal(), entity, afterId, limit);
  }
}
